import { Logger, sleep } from 'koishi'
import { PLUGIN_NAME } from './constants'

// 插件专用的 Logger 实例
export const logger = new Logger(PLUGIN_NAME)

export { sleep }

// 将 Buffer 转换为 Base64 格式的 Data URI
export function bufferToDataURI(buffer: Buffer, mime = 'image/jpeg'): string {
  return `data:${mime};base64,${buffer.toString('base64')}`
}

// 统一的错误消息提取函数
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** 按配置放开调试日志，与 ehentai-downloader 保持一致 */
export function setLoggerLevel(debug: boolean): void {
  logger.level = debug ? Logger.DEBUG : Logger.INFO
}

/** 解析 -r 页码范围，如 "1-20"、"1,3,5"、"1-5,8" */
export function parsePageRange(input: string | undefined, totalPages = 0): { indexes?: number[], error?: string } {
  if (!input) return {}
  const indexes = new Set<number>()
  for (const part of input.split(/[,，\s]+/)) {
    if (!part) continue
    const match = /^(\d+)(?:-(\d+))?$/.exec(part)
    if (!match) return { error: `无法解析页码范围：${part}` }
    const start = parseInt(match[1], 10)
    const end = match[2] ? parseInt(match[2], 10) : start
    if (!start || start > end) return { error: `无法解析页码范围：${part}` }
    if (totalPages && end > totalPages) return { error: `页码超出范围：${part}（共 ${totalPages} 页）` }
    for (let index = start; index <= end; index++) {
      if (index > 5000) return { error: '页码范围过大，请缩小范围。' }
      indexes.add(index)
    }
  }
  const sorted = [...indexes].sort((a, b) => a - b)
  return sorted.length ? { indexes: sorted } : {}
}

