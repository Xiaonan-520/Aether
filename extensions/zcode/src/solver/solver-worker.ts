/**
 * solver-worker.ts —— 求解器 worker 入口。
 *
 * 这个线程只做一件事：跑 happy-dom 求解，把结果或错误回传给父线程。
 *
 * 为什么要独立线程：SDK 在 solve 已经 resolve 之后还会继续跑内部采集，并把
 * 一个良性的 `TypeError` 甩到 Promise 链上。那是**进程级**未处理 rejection，
 * 宿主侧若用 `process.on('unhandledRejection')` 去接，会连其它业务的真实异常
 * 一起吞掉。把它关进 worker，未处理异常只影响这个线程，主线程保持原行为。
 *
 * 线程级异常（unhandledRejection / uncaughtException）在这里被记录为诊断摘要，
 * 随下一次结果上报；它们不会终止主进程，也不会静默消失。
 */
import { parentPort } from 'node:worker_threads'
import { solveTraceless, shutdownSolver, type SolveOptions } from './happy-solver.js'

export interface SolverWorkerRequest {
  id: number
  opts: SolveOptions
}

export type SolverWorkerResponse =
  | { id: number; ok: true; param: string; rejections: string[] }
  | { id: number; ok: false; error: string; rejections: string[] }

interface HostPort {
  postMessage(value: unknown): void
  on(event: 'message', listener: (value: unknown) => void): void
}

const port = parentPort as unknown as HostPort | null
/** 本线程观测到的异步错误摘要（只保留摘要，绝不包含凭据或 token）。 */
const rejections: string[] = []

function note(reason: unknown): void {
  const err = reason instanceof Error ? reason : undefined
  const entry = `${err?.name ?? 'Error'}: ${err?.message ?? String(reason)}`.slice(0, 200)
  if (rejections.length >= 8) rejections.shift()
  rejections.push(entry)
}

// Scoped to THIS thread only: nothing the extension's main thread relies on can
// be swallowed here.
process.on('unhandledRejection', note)
process.on('uncaughtException', note)

function takeRejections(): string[] {
  return rejections.splice(0, rejections.length)
}

if (port) {
  port.on('message', (value: unknown) => {
    const message = value as { type?: string; request?: SolverWorkerRequest } | undefined
    if (message?.type === 'shutdown') {
      try {
        shutdownSolver()
      } finally {
        process.exit(0)
      }
      return
    }
    if (message?.type !== 'solve' || !message.request) return
    const { id, opts } = message.request
    void solveTraceless(opts).then(
      (param) => {
        const response: SolverWorkerResponse = { id, ok: true, param, rejections: takeRejections() }
        port.postMessage(response)
      },
      (err: unknown) => {
        const response: SolverWorkerResponse = {
          id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          rejections: takeRejections(),
        }
        port.postMessage(response)
      },
    )
  })
}
