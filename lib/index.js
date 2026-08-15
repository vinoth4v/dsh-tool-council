import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'

/**
 * Model-facing `council` tool.
 *
 * Puts one question to several models at once — each on its own provider route —
 * and returns every answer side by side, optionally followed by a synthesis that
 * names where the members agreed and where they split.
 *
 * The point is disagreement: members are meant to sit on *different* providers
 * and model families, because two checkpoints of the same base model fail the
 * same way and agreeing tells you nothing.
 *
 * @module dsh-tool-council
 */

const name = 'tool-council'
const inject = ['tools', 'llm']

/** Fallback bench, used when the loader entry supplies no `members`. */
const DEFAULT_MEMBERS = [
  { provider: 'google', model: 'gemini-3.6-flash' },
  { provider: 'groq', model: 'openai/gpt-oss-120b' },
  { provider: 'nvidia', model: 'z-ai/glm-5.2' },
]

const DEFAULT_SYNTHESIS = { provider: 'google', model: 'gemini-3.6-flash' }
const DEFAULT_MAX_TOKENS = 2048
const DEFAULT_TIMEOUT_MS = 120_000
/** Hard ceiling on members per call: each one is a live provider request. */
const MAX_MEMBERS = 8

const MEMBER_SYSTEM =
  'Answer the question directly and stand behind your reasoning. ' +
  'You are one member of a panel answering independently; you cannot see the ' +
  'other answers, so do not refer to them. Be concise but complete, and state ' +
  'your uncertainty plainly where you have it.'

const SYNTHESIS_SYSTEM =
  'You are the chair of a panel. You are given one question and several ' +
  'independent answers to it. Report, in this order: (1) what the members agree ' +
  'on, (2) exactly where they disagree and what the disagreement turns on, ' +
  '(3) your own verdict, and which member you found most convincing and why. ' +
  'Never invent agreement that is not there — a genuine split is the most ' +
  'useful thing you can surface. Do not pad or repeat the answers verbatim.'

/**
 * Normalize and bound a member list.
 * @param value - candidate list from tool arguments or loader config.
 * @param fallback - list to use when `value` supplies nothing usable.
 * @returns deduplicated `{ provider, model, role? }` entries, capped at {@link MAX_MEMBERS}.
 */
function normalizeMembers(value, fallback) {
  const raw = Array.isArray(value) && value.length > 0 ? value : fallback
  const seen = new Set()
  const out = []
  for (const entry of raw ?? []) {
    const provider = typeof entry?.provider === 'string' ? entry.provider.trim() : ''
    const model = typeof entry?.model === 'string' ? entry.model.trim() : ''
    if (provider === '' || model === '') continue
    const key = `${provider}/${model}`
    if (seen.has(key)) continue
    seen.add(key)
    const role = typeof entry?.role === 'string' && entry.role.trim() !== ''
      ? entry.role.trim()
      : undefined
    out.push(role === undefined ? { provider, model } : { provider, model, role })
    if (out.length >= MAX_MEMBERS) break
  }
  return out
}

/**
 * Fuse the caller's cancellation with this call's own deadline.
 * @param signal - caller signal, when the runtime supplied one.
 * @param ms - per-member timeout in milliseconds.
 * @returns a signal aborting on whichever comes first.
 */
function withDeadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

/**
 * Run one prompt against one route and collect its text.
 *
 * A member that fails is reported, never thrown: one dead provider must not
 * collapse the whole council, which is the entire reason for polling several.
 *
 * @param ctx - plugin context exposing `ctx.llm`.
 * @param route - the `{ provider, model }` to call.
 * @param prompt - user-turn text.
 * @param system - system prompt for this call.
 * @param maxTokens - generation cap.
 * @param signal - fused cancellation signal.
 * @returns the member's answer, or a recorded error.
 */
async function ask(ctx, route, prompt, system, maxTokens, signal) {
  const started = Date.now()
  try {
    const assembler = new BlockAssembler()
    const stream = ctx.llm.stream({
      provider: route.provider,
      model: route.model,
      system,
      maxTokens,
      signal,
      messages: [
        createUserMessage({
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'plugin', plugin: 'dsh-tool-council' },
        }),
      ],
    })
    for await (const chunk of stream) {
      signal.throwIfAborted()
      assembler.push(chunk)
    }
    const text = assembler
      .blocks()
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim()
    const elapsedMs = Date.now() - started
    if (text === '') {
      return { ...route, ok: false, error: 'the model returned no text', elapsedMs }
    }
    return { ...route, ok: true, text, elapsedMs }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ...route,
      ok: false,
      // A deadline abort is indistinguishable from a caller cancel at the
      // signal, so name the timeout we set rather than guess.
      error: signal.aborted ? `aborted or timed out: ${message}` : message,
      elapsedMs: Date.now() - started,
    }
  }
}

/**
 * Frame the members' answers as the chair's input.
 * @param question - the original question.
 * @param answers - successful member results.
 * @returns the synthesis prompt.
 */
function synthesisPrompt(question, answers) {
  const parts = answers.map((answer, index) => {
    const label = answer.role === undefined
      ? `${answer.provider}/${answer.model}`
      : `${answer.role} (${answer.provider}/${answer.model})`
    return `### Member ${index + 1} — ${label}\n\n${answer.text}`
  })
  return `## Question\n\n${question}\n\n## Independent answers\n\n${parts.join('\n\n')}`
}

/**
 * Register the `council` tool.
 * @param ctx - context exposing the tools registry and the LLM seam.
 * @param config - optional `{ members, synthesis, maxTokens, timeoutMs }` overrides.
 */
function apply(ctx, config) {
  const settings = config ?? {}
  const configuredMembers = normalizeMembers(settings.members, DEFAULT_MEMBERS)
  const defaultMembers = configuredMembers.length > 0
    ? configuredMembers
    : normalizeMembers(undefined, DEFAULT_MEMBERS)
  const synthesisRoute = settings.synthesis === false
    ? undefined
    : normalizeMembers([settings.synthesis], [DEFAULT_SYNTHESIS])[0]
  const maxTokens = Number.isInteger(settings.maxTokens) && settings.maxTokens > 0
    ? settings.maxTokens
    : DEFAULT_MAX_TOKENS
  const timeoutMs = Number.isInteger(settings.timeoutMs) && settings.timeoutMs > 0
    ? settings.timeoutMs
    : DEFAULT_TIMEOUT_MS

  ctx.tools.register(
    defineTool({
      name: 'council',
      description:
        'Put one question to several different models at once and get every answer back, ' +
        'plus a synthesis of where they agree and disagree. Use it for consequential or ' +
        'contested judgement calls — architecture choices, risk assessments, reviewing a ' +
        'plan, or any question where one model\'s confident answer should not be trusted ' +
        'on its own. Members run on different providers, so a genuine split is signal. ' +
        'Do not use it for routine lookups: it costs one request per member.',
      parameters: {
        question: {
          type: 'string',
          required: true,
          description:
            'The question to put to the panel. Self-contained: members see only this text ' +
            'and none of the surrounding conversation, so include the context they need.',
        },
        members: {
          type: 'array',
          description:
            'Optional panel override. Omit to use the configured default bench. ' +
            `At most ${MAX_MEMBERS} are used.`,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              provider: {
                type: 'string',
                required: true,
                description: 'Configured provider route, e.g. "google" or "openrouter".',
              },
              model: {
                type: 'string',
                required: true,
                description: 'Model id on that route, e.g. "gemini-3.6-flash".',
              },
              role: {
                type: 'string',
                description:
                  'Optional hat for this member, e.g. "security reviewer". Shown in the synthesis.',
              },
            },
          },
        },
        synthesize: {
          type: 'boolean',
          description:
            'Whether to add a chair synthesis over the answers. Defaults to true. ' +
            'Set false to read the raw answers yourself.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            question: { type: 'string', required: true },
            answers: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  provider: { type: 'string', required: true },
                  model: { type: 'string', required: true },
                  role: { type: 'string' },
                  ok: { type: 'boolean', required: true },
                  text: { type: 'string' },
                  error: { type: 'string' },
                  elapsedMs: { type: 'number', required: true },
                },
              },
            },
            synthesis: {
              type: 'object',
              additionalProperties: false,
              properties: {
                provider: { type: 'string', required: true },
                model: { type: 'string', required: true },
                text: { type: 'string' },
                error: { type: 'string' },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: renderCouncil(value) }],
      },
      async execute(args, exec) {
        const question = typeof args.question === 'string' ? args.question.trim() : ''
        if (question === '') throw new Error('council: `question` must be a non-empty string')

        const members = normalizeMembers(args.members, defaultMembers)
        if (members.length === 0) {
          throw new Error('council: no usable members; configure `members` on the tool-council entry')
        }

        const signal = withDeadline(exec.signal, timeoutMs)
        const answers = await Promise.all(
          members.map((route) => ask(ctx, route, question, MEMBER_SYSTEM, maxTokens, signal)),
        )

        const succeeded = answers.filter((answer) => answer.ok)
        const wantSynthesis = args.synthesize !== false && synthesisRoute !== undefined
        // One answer needs no chair: there is nothing to reconcile it against.
        if (!wantSynthesis || succeeded.length < 2) {
          return { question, answers }
        }

        const chair = await ask(
          ctx,
          synthesisRoute,
          synthesisPrompt(question, succeeded),
          SYNTHESIS_SYSTEM,
          maxTokens,
          signal,
        )
        return {
          question,
          answers,
          synthesis: chair.ok
            ? { provider: chair.provider, model: chair.model, text: chair.text }
            : { provider: chair.provider, model: chair.model, error: chair.error },
        }
      },
    }),
  )
}

/**
 * Render a council result as readable text for the model and the transcript.
 * @param value - the tool's structured result.
 * @returns the rendered report.
 */
function renderCouncil(value) {
  const lines = []
  const answers = value.answers ?? []
  const ok = answers.filter((answer) => answer.ok)
  lines.push(`Council: ${ok.length}/${answers.length} members answered.`)
  for (const answer of answers) {
    const label = answer.role === undefined
      ? `${answer.provider}/${answer.model}`
      : `${answer.role} — ${answer.provider}/${answer.model}`
    lines.push('', `## ${label} (${answer.elapsedMs}ms)`)
    lines.push(answer.ok ? answer.text : `FAILED: ${answer.error}`)
  }
  if (value.synthesis !== undefined) {
    lines.push('', `## Synthesis — ${value.synthesis.provider}/${value.synthesis.model}`)
    lines.push(value.synthesis.text ?? `FAILED: ${value.synthesis.error}`)
  }
  return lines.join('\n')
}

export { apply, inject, name }
