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

const handoffSystemPrompt = (locale: Locale, earlierDigest: string) => {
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
      ].join('\n')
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
      ].join('\n')

  if (!earlierDigest) {
    return base
  }
  return `${base}\n\n${zh ? '较早对话摘要（请一并整合）：' : 'Earlier conversation summary (integrate into the final summary):'}\n${earlierDigest}`
}

/** 流式生成通用交接摘要；不写入原会话，可随时通过 AbortSignal 中断。 */
export const generateSessionHandoff = async ({
  sessionId,
  level,
  locale,
  signal,
  onStreamText,
}: {
  sessionId: string
  level: CompressionLevel
  locale: Locale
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

  const zh = locale !== 'en-US'
  const question: UserMessage = {
    id: 'handoff-export-request',
    role: 'user',
    content: zh
      ? '请严格按照系统提示的要求，总结以上对话，输出一份可直接交给其他 AI 模型续聊的结构化 Markdown 摘要。'
      : 'Following the system instructions strictly, summarize the conversation above into a structured Markdown handoff summary ready for another AI assistant.',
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
      system: handoffSystemPrompt(locale, earlierDigest),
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
