/**
 * solver-isolated.ts —— 在独立 worker 线程里运行验证码求解。
 *
 * 求解 SDK 会在任务完成后继续跑采集并抛出良性 `TypeError`。以前这层保护是
 * 在**主线程**装 `process.on('unhandledRejection')`，时间窗口内所有业务的未处理
 * 异常都会被一起吞掉。现在改为：
 *
 *   - 求解跑在 worker 线程里，异常边界就是线程边界；
 *   - 主线程只通过结构化消息接收 `{ ok, param }` / `{ ok:false, error }`；
 *   - worker 上报的异步错误摘要写进 `recentGuestRejections()` 供诊断；
 *   - 每个任务有超时，超时/取消时 terminate 该 worker，不会留下僵死线程。
 *
 * 如果 worker 入口不可用（例如某些开发/测试运行方式），退回主线程求解并打一条
 * 警告 —— 那时进程级异常不再被吞，这是有意的取舍：宁可噪音可见，也不静默丢错误。
 */
import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { noteGuestRejections, solveTraceless, shutdownSolver, type SolveOptions } from './happy-solver.js'

export interface IsolatedSolverOptions {
  /** 同时存活的 worker 上限（默认 2，与默认求解并发一致）。 */
  maxWorkers?: number
  /** 单个任务的整体超时（含线程启动），默认 60s。 */
  taskTimeoutMs?: number
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export interface IsolatedSolver {
  solve(opts: SolveOptions): Promise<string>
  shutdown(): Promise<void>
}

interface WorkerResponse {
  id: number
  ok: boolean
  param?: string
  error?: string
  rejections?: string[]
}

interface Slot {
  worker: Worker
  busy: boolean
  requestId: number
  settle?: { resolve: (param: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
}

const WORKER_URL = new URL('./solver-worker.js', import.meta.url)

class WorkerSolver implements IsolatedSolver {
  private readonly slots = new Set<Slot>()
  private readonly idle: Slot[] = []
  private readonly maxWorkers: number
  private readonly taskTimeoutMs: number
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void
  private nextId = 1
  private closed = false

  constructor(opts: IsolatedSolverOptions) {
    this.maxWorkers = Math.max(1, opts.maxWorkers ?? 2)
    this.taskTimeoutMs = Math.max(1_000, opts.taskTimeoutMs ?? 60_000)
    this.log = opts.log ?? ((level, message) => process.stderr.write(`[solver:${level}] ${message}\n`))
  }

  solve(opts: SolveOptions): Promise<string> {
    if (this.closed) return Promise.reject(new Error('solver is shut down'))
    let slot = this.idle.pop()
    if (!slot && this.slots.size < this.maxWorkers) slot = this.spawn()
    if (!slot) {
      // All workers busy: reuse the one with the fewest pending requests rather
      // than spawning past the ceiling. Callers (the token pool) already bound
      // concurrency, so this is a backstop rather than the normal path.
      slot = [...this.slots][0]
    }
    if (!slot) return Promise.reject(new Error('no solver worker available'))
    return this.dispatch(slot, opts)
  }

  private spawn(): Slot | undefined {
    let worker: Worker
    try {
      worker = new Worker(fileURLToPath(WORKER_URL))
    } catch (err) {
      this.log('error', `solver worker failed to start: ${(err as Error).message}`)
      return undefined
    }
    const slot: Slot = { worker, busy: false, requestId: 0 }
    this.slots.add(slot)
    worker.on('message', (value: unknown) => this.onMessage(slot, value as WorkerResponse))
    worker.on('error', (err) => {
      this.log('error', `solver worker crashed: ${err.message}`)
      this.failSlot(slot, new Error(`solver worker crashed: ${err.message}`))
      this.discard(slot)
    })
    worker.on('exit', (code) => {
      this.slots.delete(slot)
      const index = this.idle.indexOf(slot)
      if (index >= 0) this.idle.splice(index, 1)
      if (slot.settle) {
        const { reject, timer } = slot.settle
        clearTimeout(timer)
        slot.settle = undefined
        reject(new Error(`solver worker exited (${code}) before answering`))
      }
    })
    worker.unref()
    return slot
  }

  private dispatch(slot: Slot, opts: SolveOptions): Promise<string> {
    const id = this.nextId++
    slot.busy = true
    slot.requestId = id
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failSlot(slot, new Error(`solver task timed out after ${this.taskTimeoutMs}ms`))
        // A worker stuck inside the SDK cannot be reused safely.
        this.discard(slot)
      }, this.taskTimeoutMs)
      timer.unref?.()
      slot.settle = { resolve, reject, timer }
      try {
        slot.worker.postMessage({ type: 'solve', request: { id, opts } })
      } catch (err) {
        this.failSlot(slot, err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private onMessage(slot: Slot, response: WorkerResponse): void {
    if (!response || response.id !== slot.requestId) return
    if (Array.isArray(response.rejections) && response.rejections.length > 0) {
      noteGuestRejections(response.rejections)
    }
    const settle = slot.settle
    if (!settle) return
    clearTimeout(settle.timer)
    slot.settle = undefined
    slot.busy = false
    if (response.ok && typeof response.param === 'string') {
      settle.resolve(response.param)
      if (!this.closed) this.idle.push(slot)
    } else {
      settle.reject(new Error(response.error ?? 'solver worker returned no result'))
      if (!this.closed) this.idle.push(slot)
    }
  }

  private failSlot(slot: Slot, error: Error): void {
    const settle = slot.settle
    if (!settle) return
    clearTimeout(settle.timer)
    slot.settle = undefined
    slot.busy = false
    settle.reject(error)
  }

  private discard(slot: Slot): void {
    this.slots.delete(slot)
    const index = this.idle.indexOf(slot)
    if (index >= 0) this.idle.splice(index, 1)
    void slot.worker.terminate().catch(() => undefined)
  }

  async shutdown(): Promise<void> {
    this.closed = true
    const workers = [...this.slots]
    this.slots.clear()
    this.idle.length = 0
    for (const slot of workers) {
      if (slot.settle) {
        clearTimeout(slot.settle.timer)
        const { reject } = slot.settle
        slot.settle = undefined
        reject(new Error('solver shut down'))
      }
      try {
        slot.worker.postMessage({ type: 'shutdown' })
      } catch {
        // terminate below is enough
      }
    }
    await Promise.all(workers.map(async (slot) => {
      const timer = setTimeout(() => void slot.worker.terminate().catch(() => undefined), 1_000)
      timer.unref?.()
      await slot.worker.terminate().catch(() => undefined)
      clearTimeout(timer)
    }))
  }
}

/**
 * In-process fallback. Used when the compiled worker entry is missing (some
 * dev/test runners compile on the fly). It deliberately does NOT install any
 * process-level rejection handler.
 */
class InlineSolver implements IsolatedSolver {
  constructor(private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void) {}

  solve(opts: SolveOptions): Promise<string> {
    return solveTraceless(opts)
  }

  async shutdown(): Promise<void> {
    shutdownSolver()
  }
}

/** Create the production solver, falling back to in-process execution. */
export function createIsolatedSolver(opts: IsolatedSolverOptions = {}): IsolatedSolver {
  const log = opts.log ?? ((level, message) => process.stderr.write(`[solver:${level}] ${message}\n`))
  if (!existsSync(fileURLToPath(WORKER_URL))) {
    log('warn', 'solver worker entry not built; running the solver in-process (no process-level rejection guard)')
    return new InlineSolver(log)
  }
  return new WorkerSolver({ ...opts, log })
}
