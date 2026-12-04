import type { CompressionLevel } from '../settings.js'

/** 上下文压缩与通用摘要导出共用的三档强度配置。 */
export const COMPRESSION_LEVELS: Record<
  CompressionLevel,
  { ratio: number; cap: number; min: number; label: string }
> = {
  light: { ratio: 0.12, cap: 6000, min: 512, label: '轻' },
  balanced: { ratio: 0.08, cap: 4000, min: 512, label: '均衡' },
  aggressive: { ratio: 0.05, cap: 2500, min: 512, label: '激进' },
}

export const computeCompressionMaxTokens = (
  inputTokens: number,
  level: CompressionLevel
): number => {
  const config = COMPRESSION_LEVELS[level]
  return Math.min(config.cap, Math.max(config.min, Math.round(inputTokens * config.ratio)))
}
