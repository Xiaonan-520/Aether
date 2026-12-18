/** 配置：全部来自环境变量（Manager 注入 / docker-compose）。 */
import { parseLogLevel, type LogLevel } from './logger.js'

export interface AppConfig {
  port: number
  host: string
  /** Manager 注入的共享 Bearer；本地开发回退 EXTENSION_AUTH_TOKEN */
  authToken: string | undefined
  extensionId: string | undefined
  dataDir: string
  logLevel: LogLevel
  /** zcode.z.ai API base（测试指向 fake upstream） */
  upstreamApiBase: string
  /** 上游请求超时（Anthropic messages） */
  requestTimeoutMs: number
  /** 登录 init/poll 超时 */
  stateRequestTimeoutMs: number
  /** 人工验证码等待窗口上限（chat 被挑战时 waitForToken 的预算上限） */
  captchaWaitMs: number
  /** captcha 模式：manual（默认，人工交接）/ auto（happy-dom 求解，合规风险自担）/ off */
  captchaMode: 'manual' | 'auto' | 'off'
  /** auto 模式参数（缺省用内置默认值） */
  captchaSceneId: string | undefined
  captchaRegion: string | undefined
  captchaPrefix: string | undefined
  captchaPoolMin: number
  captchaPoolMax: number
  captchaSolveConcurrency: number
  captchaSolveTimeoutMs: number
  captchaCpuLimitPercent: number
  /**
   * Client version reported to the upstream (`X-ZCode-App-Version` / UA).
   * The edge rejects outdated clients with 3012, so this tracks the official
   * client's releases rather than this project's.
   */
  appVersion: string
  /** Auto-claim trial/weekend plans (reference `claim.enabled`, default on). */
  autoClaim: boolean
  /** Claim only this plan_id; empty = highest-priority plan in the campaign. */
  autoClaimPlanId: string | undefined
  autoClaimPollMs: number
  autoClaimCooldownMs: number
}

/**
 * Read a positive integer from the *provided* environment object.
 *
 * Reading `process.env` here silently ignored the injected map (tests, Manager
 * overrides) and made configuration untestable. Invalid values fall back to the
 * documented default; the caller decides whether that is acceptable.
 */
function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 1): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value >= min ? value : fallback
}

/** 0/1/false/true, defaulting to `fallback` for anything unrecognised. */
function boolEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase()
  if (raw === undefined || raw === '') return fallback
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true
  if (['0', 'false', 'no', 'off'].includes(raw)) return false
  return fallback
}

/** Non-empty trimmed string or undefined. */
function strEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim()
  return value !== undefined && value.length > 0 ? value : undefined
}

function parseCaptchaMode(raw: string | undefined): 'manual' | 'auto' | 'off' {
  // auto is the default: start-plan accounts need a captcha token on every
  // request (a bare request is rejected as a non-official client), so solving
  // has to be on out of the box. Operators opt out with manual/off.
  const value = String(raw ?? 'auto').toLowerCase()
  return value === 'manual' ? 'manual' : value === 'off' ? 'off' : 'auto'
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: intEnv(env, 'PORT', 8080),
    host: strEnv(env, 'HOST') ?? '0.0.0.0',
    authToken: env.GATEWAY_EXTENSION_TOKEN ?? (env.EXTENSION_AUTH_TOKEN === '' ? undefined : env.EXTENSION_AUTH_TOKEN),
    extensionId: env.GATEWAY_EXTENSION_ID,
    dataDir: strEnv(env, 'DATA_DIR') ?? '/data',
    logLevel: parseLogLevel(env.LOG_LEVEL),
    upstreamApiBase: strEnv(env, 'ZCODE_API_BASE') ?? 'https://zcode.z.ai/api/v1',
    requestTimeoutMs: intEnv(env, 'ZCODE_REQUEST_TIMEOUT_MS', 120_000),
    stateRequestTimeoutMs: intEnv(env, 'ZCODE_STATE_REQUEST_TIMEOUT_MS', 15_000),
    captchaWaitMs: intEnv(env, 'ZCODE_CAPTCHA_WAIT_MS', 60_000),
    captchaMode: parseCaptchaMode(env.ZCODE_CAPTCHA_MODE),
    captchaSceneId: strEnv(env, 'ZCODE_CAPTCHA_SCENE_ID'),
    captchaRegion: strEnv(env, 'ZCODE_CAPTCHA_REGION'),
    captchaPrefix: strEnv(env, 'ZCODE_CAPTCHA_PREFIX'),
    captchaPoolMin: intEnv(env, 'ZCODE_CAPTCHA_POOL_MIN', 5),
    captchaPoolMax: intEnv(env, 'ZCODE_CAPTCHA_POOL_MAX', 20),
    captchaSolveConcurrency: intEnv(env, 'ZCODE_CAPTCHA_SOLVE_CONCURRENCY', 2),
    captchaSolveTimeoutMs: intEnv(env, 'ZCODE_CAPTCHA_SOLVE_TIMEOUT_MS', 30_000),
    captchaCpuLimitPercent: intEnv(env, 'ZCODE_CAPTCHA_CPU_LIMIT_PCT', 70, 0),
    appVersion: strEnv(env, 'ZCODE_APP_VERSION') ?? '3.19.1',
    // Reference defaults: claim.enabled=true, auto=true, 5 min poll / 10 min cooldown.
    autoClaim: boolEnv(env, 'ZCODE_AUTO_CLAIM', true),
    autoClaimPlanId: strEnv(env, 'ZCODE_AUTO_CLAIM_PLAN_ID'),
    autoClaimPollMs: intEnv(env, 'ZCODE_AUTO_CLAIM_POLL_MS', 300_000, 1_000),
    autoClaimCooldownMs: intEnv(env, 'ZCODE_AUTO_CLAIM_COOLDOWN_MS', 600_000, 1_000),
  }
}
