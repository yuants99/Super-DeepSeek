import { createId } from '../../utils/id.js'
import { formatDate } from '../../utils/format.js'
import { streamMessage } from '../api/client.js'
import type { MessageUsage } from '../api/types.js'
import { type CompressionLevel, type Locale, useSettings } from '../settings.js'
import { CONTEXT_BUDGET, estimatePathTokens } from '../tokenEstimate.js'
import { recordUsage } from '../usage.js'
import { getVisibleMessages } from './branches.js'
import { computeCompressionMaxTokens } from './compaction.js'
import * as db from './db.js'
import { getContextRounds, toRequestMessages } from './reply.js'
import { useChatStore } from './store.js'
import type { AssistantMessage, Session, UserMessage } from './types.js'

export const HANDOFF_CUSTOM_NOTE_LIMIT = 500

export type HandoffPreviewInfo = {
  title: string
  rounds: number
  inputTokens: number
  hasCompaction: boolean
}

export type HandoffGenerateResult = {
  summary: string
  rounds: number
  inputTokens: number
  model: 'deepseek-flash' | 'deepseek-v4-pro'
  createdAt: number
}

const LEVEL_NAMES: Record<CompressionLevel, { zh: string; en: string }> = {
  light: { zh: '轻（保留较多细节）', en: 'Light (most detail)' },
  balanced: { zh: '均衡（默认）', en: 'Balanced (default)' },
  aggressive: { zh: '激进（最精简）', en: 'Aggressive (shortest)' },
}

const formatTimestamp = (ms: number) => {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const loadSessionData = async (sessionId: string): Promise<Session | null> => {
  const cache = useChatStore.getState().sessionCache
  if (Object.hasOwn(cache, sessionId)) {
    return cache[sessionId]
  }
  return (await db.loadSession(sessionId)) ?? null
}

/** 读取会话元数据与估算输入规模，供弹窗展示预览信息（不修改会话）。 */
export const loadHandoffPreviewInfo = async (
  sessionId: string
): Promise<HandoffPreviewInfo | null> => {
  const session = await loadSessionData(sessionId)
  if (!session) {
    return null
  }
  const path = getVisibleMessages(session)
  const rounds = getContextRounds(path).length
  const inputTokens = estimatePathTokens(path)
  return {
    title: session.title,
    rounds,
    inputTokens,
    hasCompaction: Boolean(session.compaction),
  }
}

/** 根据配置生成发给跨平台大模型交接的 Markdown 完整文本。 */
export const composeHandoffMarkdown = ({
  summary,
  title,
  rounds,
  level,
  includePrompt,
  locale,
  createdAt,
}: {
  summary: string
  title: string
  rounds: number
  level: CompressionLevel
  includePrompt: boolean
  locale: Locale
  createdAt: number
}): string => {
  const body = summary.trim()
  if (!includePrompt) {
    return body
  }
  const zh = locale !== 'en-US'
  const displayTitle = title.trim() || (zh ? '未命名对话' : 'Untitled chat')
  const levelText = LEVEL_NAMES[level][zh ? 'zh' : 'en']
  const timeText = formatTimestamp(createdAt)

  if (zh) {
    return [
      '> **跨平台对话交接说明（请阅读后再回复）**',
      '> 以下内容是我从另一个 AI 对话中导出的结构化上下文摘要，用于在当前新对话中延续此前的工作。',
      '> 请你：',
      '> 1. 将下方摘要视为我们已知的前置背景与既定约束，直接在此基础上继续协作；',
      '> 2. 严格区分摘要中「已确认事实」与「待办 / 不确定项」，不要自行脑补摘要未提及的历史细节；如有必要，先向我确认关键缺口；',
      '> 3. 如果我在下方直接附带了新问题，请直接回答；如果尚未附带新问题，请先用 2–3 句话简要确认你已理解当前目标与进度，并询问下一步指示。',
      '',
      '---',
      '',
      `# 对话背景摘要：${displayTitle}`,
      '',
      `- **导出时间**：${timeText}`,
      `- **原始规模**：共 ${rounds} 轮有效对话（摘要强度：${levelText}）`,
      '',
      body,
      '',
      '---',
      '',
      '> **我的后续需求 / 新问题**（可直接在此下方输入，或另起一条消息发送）：',
      '',
    ].join('\n')
  }

  return [
    '> **Cross-Platform Conversation Handoff (Read Before Replying)**',
    '> Below is a structured context summary exported from a previous AI conversation so we can seamlessly continue the work in this new session.',
    '> Please:',
    '> 1. Treat the summary below as our established background, constraints, and prior decisions;',
    '> 2. Strictly distinguish confirmed facts from open items or uncertainties—do not fabricate omitted details, and ask me to clarify if anything critical is missing;',
    '> 3. If I included a new question below, answer it directly; otherwise, briefly confirm in 2–3 sentences that you understand the current goal and status, and ask how to proceed.',
    '',
    '---',
    '',
    `# Conversation Summary: ${displayTitle}`,
    '',
    `- **Exported at**: ${timeText}`,
    `- **Source size**: ${rounds} rounds (Summary level: ${levelText})`,
    '',
    body,
    '',
    '---',
    '',
    '> **My Next Request / Follow-up** (write below or send in the next message):',
    '',
  ].join('\n')
}

export const buildHandoffFilename = (title: string, now = new Date()): string => {
  const cleaned = Array.from(title.trim(), (char) => (char.charCodeAt(0) < 32 ? '-' : char)).join(
    ''
  )
  const safe = cleaned
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
  const date = formatDate(now, '-') ?? 'export'
  return `${safe || 'deepseek-chat'}-handoff-${date}.md`
}

const handoffSystemPrompt = (locale: Locale, earlierDigest: string, customInstruction: string) => {
  const zh = locale !== 'en-US'
  const base = zh
    ? [
        '你是一个「跨平台对话交接摘要生成器」。用户要把这段对话带到另一个全新的 AI 大模型对话窗口中继续协作。',
        '请将用户提供的对话历史压缩成一份清晰、独立、结构化的 Markdown 交接摘要，确保零上下文的新模型只看这份摘要就能准确接手。',
        '【必须保留】',
        '1. 用户的核心目标、角色背景与明确约束（技术栈、语言偏好、风格或禁忌）。',
        '2. 已确认的事实、关键结论、最终方案，以及明确被否决的方案和原因（避免新模型重复踩坑）。',
        '3. 关键实体与产物：文件名、路径、函数/符号名、配置值、关键代码片段、URL、报错核心信息。',
        '4. 当前进展与待办/未完成事项、尚未确认的开放问题。',
        '【严格要求】',
        '- 删除寒暄、重复确认与无效试错过程。',
        '- 严禁编造对话中未出现的信息；不确定的内容必须明确标注「不确定」或「待确认」。',
        '- 直接使用 Markdown 二级/三级标题（`##`、`###`）和列表输出摘要正文，不要输出任何客套开场白或结束语。',
      ]
    : [
        'You are a Cross-Platform Conversation Handoff Summarizer. The user will paste this summary into a brand-new session on another AI assistant to continue working.',
        'Compress the provided conversation into a clear, self-contained, structured Markdown summary so a fresh LLM with zero prior context can seamlessly pick up where the user left off.',
        '[Must Preserve]',
        '1. User goals, background, and explicit constraints (tech stack, preferences, rules).',
        '2. Confirmed facts, key conclusions, final decisions, and rejected approaches with reasons.',
        '3. Concrete artifacts and references: file paths, symbol/function names, configs, key code snippets, URLs, and core error messages.',
        '4. Current progress, remaining tasks, and open questions.',
        '[Strict Rules]',
        '- Omit small talk, repetition, and dead-end noise.',
        '- Never fabricate details not present in the conversation; mark anything unverified as "Uncertain" or "Needs confirmation".',
        '- Output the Markdown body directly using `##` / `###` headings and bullet points, with no introductory or closing filler.',
      ]

  const parts = [base.join('\n')]
  if (customInstruction) {
    parts.push(
      zh
        ? `【用户附加要求（最高优先级）】\n${customInstruction}\n请严格按用户的上述要求调整取舍：用户强调的重点必须详细保留，用户要求忽略的内容直接省略。`
        : `[User Custom Focus (Highest Priority)]\n${customInstruction}\nStrictly follow the user's guidance above: prioritize and preserve what they emphasized, and omit what they asked to ignore.`
    )
  }
  if (earlierDigest) {
    parts.push(
      `${zh ? '较早对话摘要（请一并整合）：' : 'Earlier conversation summary (integrate into the final summary):'}\n${earlierDigest}`
    )
  }
  return parts.join('\n\n')
}

/** 流式生成通用交接摘要；不写入原会话，可随时通过 AbortSignal 中断。 */
export const generateSessionHandoff = async ({
  sessionId,
  level,
  locale,
  customInstruction = '',
  signal,
  onStreamText,
}: {
  sessionId: string
  level: CompressionLevel
  locale: Locale
  customInstruction?: string
  signal: AbortSignal
  onStreamText: (rawSummary: string) => void
}): Promise<HandoffGenerateResult> => {
  const settings = useSettings.getState()
  const apiKey = settings.apiKey ?? ''
  if (!apiKey) {
    throw new Error('Missing API key')
  }
  const session = await loadSessionData(sessionId)
  if (!session) {
    throw new Error('Session not found')
  }
  const path = getVisibleMessages(session)
  const allRounds = getContextRounds(path).length
  if (allRounds === 0 && !session.compaction) {
    throw new Error('NoContext')
  }

  let history = path
  let earlierDigest = ''
  const fullTokens = estimatePathTokens(path)
  if (session.compaction && fullTokens > CONTEXT_BUDGET) {
    const cut = path.findIndex((message) => message.id === session.compaction?.upToMessageId)
    if (cut >= 0) {
      history = path.slice(cut + 1)
      earlierDigest = session.compaction.digest
    }
  }

  const inputTokens =
    earlierDigest !== ''
      ? estimatePathTokens(history) + Math.ceil(earlierDigest.length / 2)
      : fullTokens
  const maxTokens = computeCompressionMaxTokens(inputTokens, level)
  const note = customInstruction.trim().slice(0, HANDOFF_CUSTOM_NOTE_LIMIT)

  const zh = locale !== 'en-US'
  const question: UserMessage = {
    id: 'handoff-export-request',
    role: 'user',
    content: zh
      ? `请严格按照系统提示的要求，总结以上对话，输出一份可直接交给其他 AI 模型续聊的结构化 Markdown 摘要。${note ? `\n\n我的额外要求：${note}` : ''}`
      : `Following the system instructions strictly, summarize the conversation above into a structured Markdown handoff summary ready for another AI assistant.${note ? `\n\nAdditional instruction: ${note}` : ''}`,
    files: [],
    createdAt: Date.now(),
  }

  const messages = toRequestMessages(history, question, undefined, false)
  const model = settings.modelSettings.model
  const startedAt = Date.now()
  let rawText = ''
  let latestUsage: MessageUsage | undefined

  for await (const event of streamMessage(
    apiKey,
    {
      model,
      system: handoffSystemPrompt(locale, earlierDigest, note),
      messages,
      thinking: { type: 'disabled' },
      tools: [],
      max_tokens: maxTokens,
    },
    signal
  )) {
    if (event.type === 'message_start' && event.message.usage) {
      latestUsage = event.message.usage
    } else if (event.type === 'message_delta' && event.usage) {
      latestUsage = event.usage
    } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      rawText += event.delta.text
      onStreamText(rawText)
    }
  }

  if (latestUsage && !useChatStore.getState().privacyMode) {
    const synthetic: AssistantMessage = {
      id: createId(),
      role: 'assistant',
      createdAt: startedAt,
      model,
      prefix: false,
      status: 'done',
      blocks: [],
      usage: latestUsage,
    }
    recordUsage('handoff-export', synthetic)
  }

  const summary = rawText.trim()
  if (!summary) {
    throw new Error('Empty summary')
  }

  return {
    summary,
    rounds: allRounds,
    inputTokens,
    model,
    createdAt: Date.now(),
  }
}

/** 供用户复制到其他 AI 对话平台的一键总结引导提示词。 */
export const getExternalSummarizePrompt = (locale: Locale): string =>
  locale !== 'en-US'
    ? [
        '请将我们上面的全部对话总结成一份结构化的 Markdown 交接摘要，我将把它带到另一个 AI 客户端中继续对话。',
        '请包含以下部分（有则写，无则略过，严禁编造）：',
        '1. **核心目标与背景约束**（我想解决什么问题、技术栈/前提条件/偏好）',
        '2. **已确认的事实与结论**（最终方案、已排除或否决的思路及原因）',
        '3. **关键细节与产物**（文件名、关键代码/命令、配置参数、链接或报错信息）',
        '4. **当前进度与待办事项**（已完成到哪一步、接下来还要做什么、未决问题）',
        '请直接输出摘要正文，无需额外寒暄。',
      ].join('\n')
    : [
        'Please summarize our entire conversation above into a structured Markdown handoff document so I can continue it in another AI client.',
        'Include the following sections where applicable (never fabricate details):',
        '1. **Goals & Constraints** (problem to solve, tech stack, preferences, rules)',
        '2. **Confirmed Facts & Decisions** (chosen approach, rejected options and why)',
        '3. **Key Artifacts & Details** (file paths, code/commands, configs, URLs, core errors)',
        '4. **Progress & Next Steps** (what is done, what remains, open questions)',
        'Output the summary directly without extra pleasantries.',
      ].join('\n')

/** 清理导入文本末尾可能附带的空白续写占位提示，保留核心上下文。 */
export const normalizeImportedSummary = (raw: string): string =>
  raw
    .trim()
    .replace(
      /\n+---\n+>\s*\*\*(?:我的后续需求 \/ 新问题|My Next Request \/ Follow-up)\*\*[\s\S]*$/i,
      ''
    )
    .trim()

/** 从外部导入文本推导本地兜底标题（无 API Key 或请求失败时使用）。 */
export const inferFallbackTitle = (raw: string, locale: Locale): string => {
  const zh = locale !== 'en-US'
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  for (const line of lines) {
    const handoffMatch = /^#\s*(?:对话背景摘要|Conversation Summary)[:：]\s*(.+)$/i.exec(line)
    if (handoffMatch?.[1]?.trim()) {
      return handoffMatch[1].trim().slice(0, 48)
    }
  }
  for (const line of lines) {
    if (
      line.startsWith('>') ||
      line === '---' ||
      /^[-*]\s*\*\*(?:导出时间|原始规模|Exported at|Source size)/i.test(line)
    ) {
      continue
    }
    const clean = line
      .replace(/^#+\s*/, '')
      .replace(/[*_`[\]]/g, '')
      .trim()
    if (clean) {
      return clean.slice(0, 32)
    }
  }
  return zh ? '导入的对话' : 'Imported chat'
}

/** 调用模型为外部导入的对话摘要生成简洁标题；无 Key 或失败时自动降级为本地提炼标题。 */
export const generateTitleFromSummary = async ({
  content,
  apiKey,
  locale,
  signal,
}: {
  content: string
  apiKey: string | null
  locale: Locale
  signal?: AbortSignal
}): Promise<string> => {
  const trimmed = content.trim()
  const fallback = inferFallbackTitle(trimmed, locale)
  if (!apiKey || !trimmed) {
    return fallback
  }
  const settings = useSettings.getState()
  const zh = locale !== 'en-US'
  const excerpt = trimmed.slice(0, 6000)
  const startedAt = Date.now()
  let titleText = ''
  let latestUsage: MessageUsage | undefined

  try {
    for await (const event of streamMessage(
      apiKey,
      {
        model: settings.modelSettings.model,
        system: zh
          ? '你是一个标题生成器。请根据用户提供的对话摘要，提炼一个简短、准确、能概括主题的中文或对应语言对话标题（4～18个字）。只输出标题本身，不要加引号、书名号或句号。'
          : 'You are a title generator. Summarize the provided conversation context into a concise, descriptive chat title (3–8 words). Output only the title text without quotes or trailing punctuation.',
        messages: [
          {
            role: 'user',
            content: zh
              ? `请为以下导入的对话背景生成一个简短标题：\n\n${excerpt}`
              : `Generate a concise title for this imported conversation context:\n\n${excerpt}`,
          },
        ],
        thinking: { type: 'disabled' },
        tools: [],
        max_tokens: 48,
      },
      signal ?? new AbortController().signal
    )) {
      if (event.type === 'message_start' && event.message.usage) {
        latestUsage = event.message.usage
      } else if (event.type === 'message_delta' && event.usage) {
        latestUsage = event.usage
      } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        titleText += event.delta.text
      }
    }
    if (latestUsage && !useChatStore.getState().privacyMode) {
      const synthetic: AssistantMessage = {
        id: createId(),
        role: 'assistant',
        createdAt: startedAt,
        model: settings.modelSettings.model,
        prefix: false,
        status: 'done',
        blocks: [],
        usage: latestUsage,
      }
      recordUsage('handoff-import-title', synthetic)
    }
    const clean = titleText
      .trim()
      .replace(/^["'“”《》【】「」]+|["'“”《》【】「」。.!！]+$/g, '')
      .replace(/\s+/g, ' ')
      .slice(0, 60)
    return clean || fallback
  } catch {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    return fallback
  }
}
