import type { JSONSchema, Tool, ToolResult } from '../../core/agent-context/index.js'

const MAX_QUESTIONS = 8
const GENERIC_OPTION_LABELS = new Set(['其他', '其它', 'other', 'others'])

const optionListSchema: JSONSchema = {
  type: 'array',
  description: 'Must contain at least 2 meaningful, specific options. Do NOT use only a single "其他/Other" option.',
  minItems: 2,
  items: {
    type: 'object',
    properties: {
      label: { type: 'string' },
      description: { type: 'string' },
    },
    required: ['label'],
  },
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

function invalidArgs(message: string): ToolResult {
  return {
    success: false,
    error: 'ASK_USER_INVALID_ARGUMENTS',
    output: JSON.stringify({
      code: 'ASK_USER_INVALID_ARGUMENTS',
      retryable: true,
      message,
    }),
  }
}

function validateQuestionItem(item: Record<string, unknown>, prefix: string): string | null {
  const question = typeof item.question === 'string' ? item.question.trim() : ''
  if (!question) return `${prefix}question must be a non-empty string.`
  if (item.header !== undefined && typeof item.header !== 'string') {
    return `${prefix}header must be a string when provided.`
  }
  if (item.multiSelect !== undefined && typeof item.multiSelect !== 'boolean') {
    return `${prefix}multiSelect must be a boolean when provided.`
  }
  if (!Array.isArray(item.options) || item.options.length < 2) {
    return `${prefix}options must contain at least 2 concrete, actionable choices.`
  }
  const labels = new Set<string>()
  let concreteCount = 0
  for (const option of item.options) {
    let label = ''
    if (typeof option === 'string') {
      label = option.trim()
    } else if (isRecord(option) && typeof option.label === 'string') {
      label = option.label.trim()
      if (option.description !== undefined && typeof option.description !== 'string') {
        return `${prefix}option description must be a string when provided.`
      }
    }
    if (!label) return `${prefix}every option must provide a non-empty label.`
    const normalized = label.toLowerCase()
    labels.add(normalized)
    if (!GENERIC_OPTION_LABELS.has(normalized)) concreteCount += 1
  }
  if (labels.size < 2 || concreteCount < 1) {
    return `${prefix}options must provide at least 2 distinct concrete choices, not only generic "其他/Other" placeholders.`
  }
  return null
}

function validateAskUserArgs(args: unknown): ToolResult | undefined {
  if (!isRecord(args)) return invalidArgs('ask_user arguments must be a JSON object.')
  const hasQuestions = Object.hasOwn(args, 'questions') && args.questions !== undefined
  const hasSingleFields =
    (Object.hasOwn(args, 'question') && args.question !== undefined)
    || (Object.hasOwn(args, 'options') && args.options !== undefined)
    || (Object.hasOwn(args, 'multiSelect') && args.multiSelect !== undefined)

  if (hasQuestions && hasSingleFields) {
    return invalidArgs('Do not mix questions[] with top-level question/options/multiSelect; use either single-question fields or questions[] exclusively.')
  }

  if (hasQuestions) {
    if (!Array.isArray(args.questions) || args.questions.length < 1 || args.questions.length > MAX_QUESTIONS) {
      return invalidArgs(`questions must be an array with 1 to ${MAX_QUESTIONS} question objects.`)
    }
    const seenIds = new Set<string>()
    for (let index = 0; index < args.questions.length; index += 1) {
      const entry = args.questions[index]
      if (!isRecord(entry)) {
        return invalidArgs(`questions[${index}] must be an object with question and options.`)
      }
      if (entry.id !== undefined) {
        if (typeof entry.id !== 'string' || !entry.id.trim()) {
          return invalidArgs(`questions[${index}].id must be a non-empty string when provided.`)
        }
        const normalizedId = entry.id.trim()
        if (seenIds.has(normalizedId)) {
          return invalidArgs(`questions[${index}].id "${normalizedId}" is duplicated.`)
        }
        seenIds.add(normalizedId)
      }
      const error = validateQuestionItem(entry, `questions[${index}].`)
      if (error) return invalidArgs(error)
    }
    return undefined
  }

  const error = validateQuestionItem(args, '')
  if (error) return invalidArgs(error)
  return undefined
}

export const askUserTool: Tool = {
  name: 'ask_user',
  displayName: '向用户提问',
  description: `ONLY USE THIS TOOL when you need the user to make a critical decision among specific options to continue a complex task. For normal conversational questions, open-ended clarifications, or when chatting naturally, DO NOT use this tool — just output your question as plain text.

IMPORTANT RULES for options:
1. You MUST provide at least 2 meaningful, specific options.
2. NEVER call this tool with only one option (e.g. only "其他" / "Other") — that is not a real choice and is forbidden.
3. Each option label must be a concrete, actionable choice. Generic options like "其他" or "继续" alone are not acceptable.
4. If you cannot think of at least 2 meaningful options, do NOT call this tool — instead ask the question as a follow-up in plain assistant text.
5. When you have multiple independent decisions to confirm in the same turn, batch them into ONE ask_user call using \`questions\` (1-8 items) instead of emitting multiple parallel ask_user calls. Do not mix \`questions\` with top-level \`question\`/\`options\`/\`multiSelect\`.`,
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string' },
      options: optionListSchema,
      multiSelect: { type: 'boolean' },
      questions: {
        type: 'array',
        description: 'Batch 1-8 independent questions into a single ask_user call instead of parallel calls. Mutually exclusive with top-level question/options/multiSelect.',
        minItems: 1,
        maxItems: MAX_QUESTIONS,
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Optional unique identifier for this question within the batch.' },
            header: { type: 'string', description: 'Optional short tab label shown in the multi-question switcher.' },
            question: { type: 'string' },
            options: optionListSchema,
            multiSelect: { type: 'boolean' },
          },
          required: ['question', 'options'],
        },
      },
    },
    oneOf: [
      {
        required: ['question', 'options'],
        not: { required: ['questions'] },
      },
      {
        required: ['questions'],
        not: { anyOf: [{ required: ['question'] }, { required: ['options'] }, { required: ['multiSelect'] }] },
      },
    ],
  },
  preflight: async (args) => validateAskUserArgs(args),
  execute: async () => {
    return {
      success: true,
      output: `提问请求已发出，等待用户选择。`,
    }
  },
}