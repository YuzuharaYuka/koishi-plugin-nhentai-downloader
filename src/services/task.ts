/**
 * 下载任务注册表。
 *
 * 以「平台:频道:用户」为作用域，每个画廊一个任务（作用域 + 画廊 ID），
 * 这样同一会话里连续下载不同漫画时不会互相取消；只有重复下载同一本时才会
 * 取消上一次同画廊任务，避免同一文件被两个任务同时写。
 *
 * 同时暂存最近一次逐张下载失败的页码，供 `nh.retry` 只补下失败的那几页。
 */
export const CANCELLED = '已取消'

export class TaskCancelledError extends Error {
  constructor() {
    super('任务已取消')
    this.name = 'TaskCancelledError'
  }
}

export class DownloadTask {
  readonly startedAt = Date.now()
  readonly controller = new AbortController()
  cancelled = false

  constructor(
    /** 任务唯一键：`${作用域}#${画廊 ID}` */
    readonly key: string,
    readonly galleryId: string,
    readonly outputType: 'pdf' | 'zip' | 'img',
    readonly pageCount: number,
  ) {}

  get signal(): AbortSignal {
    return this.controller.signal
  }

  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    this.controller.abort()
  }

  throwIfCancelled(): void {
    if (this.cancelled) throw new TaskCancelledError()
  }
}

interface FailedRecord {
  galleryId: string
  indexes: number[]
  at: number
}

/** 失败记录保留多久，超过后 `nh.retry` 视为无可用记录 */
const FAILED_TTL_MS = 30 * 60 * 1000

/** 作用域与画廊 ID 拼成任务键；用 `#` 分隔，避免与 `platform:guild:user` 冲突 */
function taskKey(scope: string, galleryId: string): string {
  return `${scope}#${galleryId}`
}

export class TaskStore {
  private tasks = new Map<string, DownloadTask>()
  private failed = new Map<string, FailedRecord>()

  /**
   * 开始一个任务。
   * 只有同一作用域下重复下载**同一画廊**时才会取消旧任务；
   * 下载不同画廊会各自保留、并行进行。
   */
  start(scope: string, galleryId: string, outputType: 'pdf' | 'zip' | 'img', pageCount: number): DownloadTask {
    const key = taskKey(scope, galleryId)
    this.tasks.get(key)?.cancel()
    const task = new DownloadTask(key, galleryId, outputType, pageCount)
    this.tasks.set(key, task)
    return task
  }

  get(scope: string, galleryId: string): DownloadTask | undefined {
    return this.tasks.get(taskKey(scope, galleryId))
  }

  /** 取消同一作用域下某个画廊的任务，返回被取消的任务（没有则 undefined） */
  cancel(scope: string, galleryId: string): DownloadTask | undefined {
    const task = this.tasks.get(taskKey(scope, galleryId))
    if (!task) return undefined
    task.cancel()
    return task
  }

  /** 取消同一作用域下所有进行中的任务（`nh.cancel` 使用） */
  cancelScope(scope: string): DownloadTask[] {
    const prefix = `${scope}#`
    const cancelled: DownloadTask[] = []
    for (const [key, task] of this.tasks) {
      if (!key.startsWith(prefix)) continue
      task.cancel()
      cancelled.push(task)
    }
    return cancelled
  }

  /** 取消所有任务（插件卸载时使用） */
  clear(): void {
    for (const task of this.tasks.values()) task.cancel()
    this.tasks.clear()
    this.failed.clear()
  }

  finish(key: string, task: DownloadTask): void {
    if (this.tasks.get(key) === task) this.tasks.delete(key)
  }

  /** 记录失败页，供重试使用 */
  setFailed(scope: string, galleryId: string, indexes: number[]): void {
    if (indexes.length === 0) {
      this.failed.delete(scope)
      return
    }
    this.failed.set(scope, { galleryId, indexes: [...indexes].sort((a, b) => a - b), at: Date.now() })
  }

  /** 取出失败记录（不过期则保留，便于重复重试） */
  takeFailed(scope: string): FailedRecord | undefined {
    const record = this.failed.get(scope)
    if (!record) return undefined
    if (Date.now() - record.at > FAILED_TTL_MS) {
      this.failed.delete(scope)
      return undefined
    }
    return record
  }

  clearFailed(scope: string): void {
    this.failed.delete(scope)
  }
}
