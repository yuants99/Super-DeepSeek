import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  HANDOFF_CUSTOM_NOTE_LIMIT,
  buildHandoffFilename,
  composeHandoffMarkdown,
  generateSessionHandoff,
  loadHandoffPreviewInfo,
  type HandoffGenerateResult,
  type HandoffPreviewInfo,
} from '../../services/chat/handoff.js'
import { computeCompressionMaxTokens } from '../../services/chat/compaction.js'
import { writeClipboard } from '../../services/clipboard.js'
import { type CompressionLevel, type Locale, useSettings } from '../../services/settings.js'
import { estimateTextTokens } from '../../services/tokenEstimate.js'
import { Button } from '../base/Button.js'
import { IconCheckOutline16, IconCopyOutline16, IconDownloadOutline16 } from '../base/icons.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { Switch } from '../base/Switch.js'
import { VoiceInputButton } from '../base/VoiceInputButton.js'
import { showToast } from '../base/toastState.js'
import { Markdown } from '../markdown/Markdown.js'
import styles from './SessionHandoffModal.module.css'

const LEVEL_META: {
  value: CompressionLevel
  label: TranslationKey
  desc: TranslationKey
}[] = [
  { value: 'light', label: 'compressionLight', desc: 'compressionLightDesc' },
  { value: 'balanced', label: 'compressionBalanced', desc: 'compressionBalancedDesc' },
  { value: 'aggressive', label: 'compressionAggressive', desc: 'compressionAggressiveDesc' },
]

/** 跨平台通用导出弹窗：复用三档摘要压缩并封装交接提示词，支持复制与导出 Markdown。 */
export const SessionHandoffModal = ({
  sessionId,
  sessionTitle,
  onClose,
}: {
  sessionId: string
  sessionTitle: string
  onClose: () => void
}) => {
  const t = useTranslate()
  const defaultCompression = useSettings((state) => state.modelSettings.compression)
  const appLocale = useSettings((state) => state.locale)
  const currentModel = useSettings((state) => state.modelSettings.model)

  const [info, setInfo] = useState<HandoffPreviewInfo | null>(null)
  const [infoLoaded, setInfoLoaded] = useState(false)
  const [level, setLevel] = useState<CompressionLevel>(defaultCompression)
  const [customNote, setCustomNote] = useState('')
  const [includePrompt, setIncludePrompt] = useState(true)
  const [templateLocale, setTemplateLocale] = useState<Locale>(appLocale)

  const [generating, setGenerating] = useState(false)
  const [streamingSummary, setStreamingSummary] = useState('')
  const [streamCreatedAt, setStreamCreatedAt] = useState(() => Date.now())
  const [result, setResult] = useState<HandoffGenerateResult | null>(null)
  const [manualText, setManualText] = useState<string | null>(null)
  const [tab, setTab] = useState<'preview' | 'edit'>('preview')
  const [errorKey, setErrorKey] = useState<'handoffNoContext' | 'handoffFailed' | null>(null)
  const [copied, setCopied] = useState(false)

  const controllerRef = useRef<AbortController | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    void loadHandoffPreviewInfo(sessionId)
      .then((loaded) => {
        if (!cancelled) {
          setInfo(loaded)
          setInfoLoaded(true)
          if (loaded && loaded.rounds === 0 && !loaded.hasCompaction) {
            setErrorKey('handoffNoContext')
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          setInfoLoaded(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  useEffect(
    () => () => {
      controllerRef.current?.abort()
      clearTimeout(copyTimerRef.current)
    },
    []
  )

  const composedOutput = useMemo(() => {
    if (generating) {
      if (!streamingSummary.trim()) {
        return ''
      }
      return composeHandoffMarkdown({
        summary: streamingSummary,
        title: info?.title ?? sessionTitle,
        rounds: info?.rounds ?? 0,
        level,
        includePrompt,
        locale: templateLocale,
        createdAt: streamCreatedAt,
      })
    }
    if (!result) {
      return ''
    }
    return composeHandoffMarkdown({
      summary: result.summary,
      title: info?.title ?? sessionTitle,
      rounds: result.rounds,
      level,
      includePrompt,
      locale: templateLocale,
      createdAt: result.createdAt,
    })
  }, [
    generating,
    streamingSummary,
    result,
    info,
    sessionTitle,
    level,
    includePrompt,
    templateLocale,
    streamCreatedAt,
  ])

  const finalMarkdown = manualText ?? composedOutput
  const hasOutput = finalMarkdown.trim().length > 0
  const charCount = finalMarkdown.length
  const tokenEstimate = useMemo(() => estimateTextTokens(finalMarkdown), [finalMarkdown])

  const startGenerate = async () => {
    if (generating) {
      return
    }
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setGenerating(true)
    setErrorKey(null)
    setResult(null)
    setManualText(null)
    setStreamingSummary('')
    setStreamCreatedAt(Date.now())
    setTab('preview')

    try {
      const generated = await generateSessionHandoff({
        sessionId,
        level,
        locale: templateLocale,
        customInstruction: customNote,
        signal: controller.signal,
        onStreamText: (text) => {
          if (!controller.signal.aborted) {
            setStreamingSummary(text)
          }
        },
      })
      if (!controller.signal.aborted) {
        setResult(generated)
      }
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        return
      }
      const message = error instanceof Error ? error.message : ''
      setErrorKey(message === 'NoContext' ? 'handoffNoContext' : 'handoffFailed')
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null
      }
      if (!controller.signal.aborted) {
        setGenerating(false)
      }
    }
  }

  const stopGenerate = () => {
    controllerRef.current?.abort()
    controllerRef.current = null
    setGenerating(false)
  }

  const closeModal = () => {
    controllerRef.current?.abort()
    onClose()
  }

  const copyMarkdown = async () => {
    if (!hasOutput || generating) {
      return
    }
    await writeClipboard(finalMarkdown)
    setCopied(true)
    clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopied(false), 1500)
    showToast({ key: 'handoffCopied' })
  }

  const exportMarkdownFile = () => {
    if (!hasOutput || generating) {
      return
    }
    const blob = new Blob([finalMarkdown], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = buildHandoffFilename(info?.title ?? sessionTitle)
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    showToast({ key: 'handoffExported' })
  }

  const noContext = infoLoaded && info !== null && info.rounds === 0 && !info.hasCompaction

  return (
    <Modal
      title={`${t('handoffTitle')} · ${sessionTitle}`}
      closable
      className={styles.modal}
      mainClassName={styles.main}
      onClose={closeModal}
      footer={
        <div className={styles.footer}>
          <span className={styles.footerSpacer}>{result ? result.model : currentModel}</span>
          <Button variant="outlined" size="m" onClick={closeModal}>
            {t('close')}
          </Button>
          <Button
            variant="outlined"
            size="m"
            disabled={!hasOutput || generating}
            onClick={() => void copyMarkdown()}
          >
            {copied ? <IconCheckOutline16 /> : <IconCopyOutline16 />}
            {copied ? t('copied') : t('handoffCopy')}
          </Button>
          <Button size="m" disabled={!hasOutput || generating} onClick={exportMarkdownFile}>
            <IconDownloadOutline16 />
            {t('handoffExportMd')}
          </Button>
        </div>
      }
    >
      <div className={styles.subtitle}>{t('handoffSubtitle')}</div>
      {info ? (
        <div className={styles.sourceMeta}>
          {t('handoffSourceStats', {
            rounds: info.rounds,
            tokens: info.inputTokens,
          })}
        </div>
      ) : null}

      <div className={styles.sectionTitle}>{t('handoffLevelTitle')}</div>
      <div role="radiogroup" aria-label={t('handoffLevelTitle')} className={styles.levels}>
        {LEVEL_META.map((item) => {
          const cap = info
            ? computeCompressionMaxTokens(info.inputTokens, item.value)
            : computeCompressionMaxTokens(50_000, item.value)
          return (
            <button
              key={item.value}
              type="button"
              role="radio"
              aria-checked={level === item.value}
              disabled={generating}
              className={clsx(styles.levelCard, level === item.value && styles.levelCardActive)}
              onClick={() => setLevel(item.value)}
            >
              <div className={styles.levelHead}>
                <span className={styles.levelName}>{t(item.label)}</span>
                <span className={styles.levelBudget}>{t('handoffLevelBudget', { cap })}</span>
              </div>
              <span className={styles.levelDesc}>{t(item.desc)}</span>
            </button>
          )
        })}
      </div>

      <div className={styles.noteSection}>
        <div className={styles.noteHead}>
          <span className={styles.sectionTitle}>{t('handoffCustomNoteLabel')}</span>
          <div className={styles.noteHeadRight}>
            <VoiceInputButton
              onText={(text) =>
                setCustomNote((prev) =>
                  `${prev}${prev.trim() ? ' ' : ''}${text}`.slice(0, HANDOFF_CUSTOM_NOTE_LIMIT)
                )
              }
            />
            <span
              className={clsx(
                styles.noteCounter,
                customNote.length >= HANDOFF_CUSTOM_NOTE_LIMIT && styles.noteCounterLimit
              )}
            >
              {customNote.length}/{HANDOFF_CUSTOM_NOTE_LIMIT}
            </span>
          </div>
        </div>
        <textarea
          className={styles.noteInput}
          rows={2}
          maxLength={HANDOFF_CUSTOM_NOTE_LIMIT}
          disabled={generating}
          value={customNote}
          placeholder={t('handoffCustomNotePlaceholder')}
          aria-label={t('handoffCustomNoteLabel')}
          onChange={(event) => setCustomNote(event.target.value)}
        />
        <div className={styles.noteHint}>{t('handoffCustomNoteHint')}</div>
      </div>

      <div className={styles.optionsBar}>
        <label className={styles.optionToggle}>
          <Switch
            checked={includePrompt}
            ariaLabel={t('handoffIncludePrompt')}
            onChange={setIncludePrompt}
          />
          <span>{t('handoffIncludePrompt')}</span>
        </label>
        <div className={styles.optionRight}>
          <span className={styles.langLabel}>{t('handoffTemplateLang')}</span>
          <Select
            ariaLabel={t('handoffTemplateLang')}
            value={templateLocale}
            options={[
              { value: 'zh-CN', label: '中文' },
              { value: 'en-US', label: 'English' },
            ]}
            onChange={(value) => {
              if (!generating) {
                setTemplateLocale(value)
              }
            }}
          />
          {generating ? (
            <Button variant="outlined" size="s" onClick={stopGenerate}>
              {t('handoffStop')}
            </Button>
          ) : (
            <Button
              size="s"
              disabled={!infoLoaded || noContext}
              onClick={() => void startGenerate()}
            >
              {result ? t('handoffRegenerate') : t('handoffGenerate')}
            </Button>
          )}
        </div>
      </div>

      {errorKey ? <div className={styles.errorBox}>{t(errorKey)}</div> : null}

      <div className={styles.outputBox}>
        <div className={styles.outputBar}>
          <div className={styles.tabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'preview'}
              className={clsx(styles.tab, tab === 'preview' && styles.tabActive)}
              onClick={() => setTab('preview')}
            >
              {t('handoffTabPreview')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'edit'}
              disabled={generating || !hasOutput}
              className={clsx(styles.tab, tab === 'edit' && styles.tabActive)}
              onClick={() => setTab('edit')}
            >
              {t('handoffTabEdit')}
            </button>
          </div>
          <div className={styles.outputMeta}>
            {manualText !== null ? (
              <>
                <span className={styles.editedBadge}>{t('handoffEditedBadge')}</span>
                <button
                  type="button"
                  className={styles.resetLink}
                  onClick={() => setManualText(null)}
                >
                  {t('handoffResetEdit')}
                </button>
              </>
            ) : null}
            {hasOutput ? (
              <span>{t('handoffStats', { chars: charCount, tokens: tokenEstimate })}</span>
            ) : null}
          </div>
        </div>

        {!hasOutput ? (
          <div className={styles.placeholder}>
            {generating ? t('handoffGenerating') : t('handoffPlaceholder')}
          </div>
        ) : tab === 'preview' ? (
          <div className={styles.previewArea}>
            <Markdown
              content={finalMarkdown}
              loading={generating}
              cacheKey={`handoff-${sessionId}`}
              disableLink={false}
            />
          </div>
        ) : (
          <textarea
            className={styles.editorArea}
            spellCheck={false}
            value={finalMarkdown}
            onChange={(event) => setManualText(event.target.value)}
          />
        )}
      </div>
    </Modal>
  )
}
