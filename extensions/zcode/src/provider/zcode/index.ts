/**
 * ZCode provider facade（Extension Protocol v1）。
 *
 * 职责：把 zcode.z.ai 上游（Anthropic Messages 形态）桥接到协议形状。
 * 多账号语义与 workbuddycn 一致，并修复了审查中发现的三个问题：
 *
 *   1. re-enable 状态机：disable→enable 不再把有凭据的账号打成 pending
 *      （workbuddycn 的 bug：有凭据的账号会卡死在 pending，被池子排除）；
 *   2. 登录轮询单飞：GET /v1/accounts/:id 并发触发 advanceLogin 时，
 *      同账号共享一次上游 poll（workbuddycn 没有）；
 *   3. 模型缓存按账号隔离（store 层 schema 已带 account_id 主键）。
 *
 * ZCode 特性：凭据是静态的（coding-plan JWT 无刷新端点），
 * supportsRefreshToken=false；验证码为人工交接（auto-submit 缓存）。
 */
import type { AppConfig } from '../../util/config.js'
import type { Logger } from '../../util/logger.js'
import { randomUUID } from 'node:crypto'
import type { Store, ZCodeCredentialRecord, AccountRow } from '../../storage/store.js'
import { hasUsableCredential } from '../../storage/store.js'
import type {
  AccountStatus, ChatChunk, ChatResult, CreateAccountResponse, ExtensionAccount,
  ExtensionChatRequest, ProtocolModelInfo, QuotaSnapshotV1,
} from '../../protocol/types.js'
import { errors, ProtocolError } from '../../protocol/errors.js'
import {
  ZCODE_MODELS, MODEL_NAME_MAP,
  authHeaders, upstreamFor, bareModel,
} from './catalog.js'
import { ZCodeCaptchaManager, ZCodeCaptchaUnavailableError } from './captcha-store.js'
import { CaptchaService } from './captcha-service.js'
import type { Fetcher } from './upstream-auth.js'
import { fetchQuotaRaw } from './upstream-quota.js'
import type { AutoClaimRuntime } from './claim/runtime.js'
import { anthropicEventToChunk, fromAnthropicResponse, mergeUsage, toAnthropicBody, type ZCodePlan } from './anthropic.js'
import { detectPlanFromBilling, modelAllowedForPlan, PLAN_MODELS } from './plan.js'

export interface ProviderOptions {
  config: AppConfig
  store: Store
  logger: Logger
  fetcher?: Fetcher
  captcha?: ZCodeCaptchaManager
}

export interface ChatRuntimeContext {
  accountId: string
  requestId: string
  deadlineMs: number
  signal?: AbortSignal
}

interface LoginSession {
  flowId: string
  pollToken: string
  startedAt: number
}

/** 登录轮询的时间上限（与 Core 内置适配器一致：5 分钟） */
const LOGIN_TTL_MS = 5 * 60_000
/** 内置静态模型目录（zcode 无公开模型发现端点） */
const MODEL_TTL_MS = 10 * 60_000
const QUOTA_TTL_MS = 60_000

export class ZCodeProvider {
  private readonly apiBase: string
  private readonly sessions = new Map<string, LoginSession>()
  /** 登录轮询单飞（修复点 2）：同账号并发 GET 共享一次上游 poll */
  private readonly loginInFlight = new Map<string, Promise<void>>()
  /** 套餐探测单飞：同账号并发首次聊天只付一次 billing 往返 */
  private readonly planProbes = new Map<string, Promise<void>>()
  private readonly captcha: ZCodeCaptchaManager
  /** Optional: only present when `startApp` wired the claim runtime. */
  private autoClaim: AutoClaimRuntime | undefined
  private readonly fetcher: Fetcher

  readonly captchaService: CaptchaService

  constructor(private readonly opts: ProviderOptions) {
    this.apiBase = opts.config.upstreamApiBase
    this.captchaService = new CaptchaService({
      mode: opts.config.captchaMode,
      sceneId: opts.config.captchaSceneId,
      region: opts.config.captchaRegion,
      prefix: opts.config.captchaPrefix,
      poolMin: opts.config.captchaPoolMin,
      poolMax: opts.config.captchaPoolMax,
      solveConcurrency: opts.config.captchaSolveConcurrency,
      solveTimeoutMs: opts.config.captchaSolveTimeoutMs,
      cpuLimitPercent: opts.config.captchaCpuLimitPercent,
      log: (lvl, m) => opts.logger.log(lvl, m),
    })
    this.captcha = opts.captcha ?? new ZCodeCaptchaManager({ fetcher: opts.fetcher, configUrl: `${opts.config.upstreamApiBase}/client/configs?app_version=3.0.0&platform=win32` })
    this.fetcher = opts.fetcher ?? fetch.bind(globalThis)
  }

  getCaptcha(): ZCodeCaptchaManager {
    return this.captcha
  }

  /** Wired by `startApp`; absent in tests that do not exercise claiming. */
  setAutoClaim(runtime: AutoClaimRuntime): void {
    this.autoClaim = runtime
  }

  getAutoClaim(): AutoClaimRuntime | undefined {
    return this.autoClaim
  }

  /** 请求结束（含长流式）后调用：刷新 auto 池的活跃时钟 */
  touchCaptcha(): void {
    this.captchaService.touch()
  }

  async shutdownCaptcha(): Promise<void> {
    await this.captchaService.shutdown()
  }

  // ── 上游请求（Anthropic Messages）──────────────────────
  private chatHeaders(
    credential: ZCodeCredentialRecord,
    verifyParam: string | null,
    captchaRegion?: string | null,
  ): Record<string, string> {
    // Identity header set mirrors the live client's LLM source-headers builder
    // (TriDefender/zcode-api `buildLlmIdentityHeaders`). The edge answers
    // `3012 This client is not supported` when these do not look like official
    // client traffic — a bare `ZCode/x.y.z` UA is enough to be rejected.
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...authHeaders(credential),
      'anthropic-version': '2023-06-01',
      'HTTP-Referer': 'https://zcode.z.ai/',
      'User-Agent': `ZCode/${this.appVersion()} ${ANTHROPIC_SDK_UA}`,
      'X-ZCode-App-Version': this.appVersion(),
      'X-Title': 'Z Code@zcode',
      'X-Release-Channel': 'production',
      'X-Client-Language': 'en-US',
      'X-Client-Timezone': 'Asia/Shanghai',
      'X-ZCode-Agent': 'glm',
      'X-Platform': `${process.platform}-${process.arch}`,
      'X-Os-Category': osCategory(),
      'x-request-id': randomUUID(),
      'x-zcode-session-type': 'main',
      'x-zcode-trace-id': randomUUID(),
    }
    if (verifyParam) {
      headers['X-Aliyun-Captcha-Verify-Param'] = verifyParam
      // The start-plan edge validates the pair: a verify-param without its
      // region is a shape no real client produces.
      if (captchaRegion) headers['X-Aliyun-Captcha-Verify-Region'] = captchaRegion
    }
    return headers
  }

  /**
   * POST 上游 Anthropic 端点。
   * 挑战检测（403 头变体 / 3007 体变体）→ captcha.invalidate + 抛
   * ZCodeCaptchaUnavailableError，让 sendWithRetry 走一次 resolve+retry。
   */
  private async postMessages(
    credential: ZCodeCredentialRecord,
    req: ExtensionChatRequest,
    upstreamModel: string,
    verifyParam: string | null,
    plan: ZCodePlan,
    signal?: AbortSignal,
  ): Promise<Response> {
    const response = await this.fetcher(upstreamFor(credential, this.apiBase), {
      method: 'POST',
      headers: this.chatHeaders(credential, verifyParam, verifyParam ? this.captchaRegion() : null),
      body: JSON.stringify(toAnthropicBody(req, upstreamModel, plan)),
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) {
      const challenge = await detectChallenge(response)
      if (challenge) {
        this.captcha.invalidate()
        throw new ZCodeCaptchaUnavailableError('expired', `captcha rejected by upstream (${challenge})`)
      }
      throw await toUpstreamError(response)
    }
    return response
  }

  /**
   * 完整重试流：
   * - coding-plan：条件验证码 —— 先带缓存令牌（可能没有），被挑战后再补。
   * - start-plan：每一发都必须带令牌（裸发是真实客户端永不产生的形态，
   *   edge 直接判非官方客户端），因此**先取令牌再发**，取不到就有界重试后
   *   诚实报错，绝不裸发。
   * 被拒后 invalidate → 重新取（auto 求解 / manual 等待人工）。
   */
  private async sendWithRetry(
    credential: ZCodeCredentialRecord,
    req: ExtensionChatRequest,
    upstreamModel: string,
    plan: ZCodePlan,
    signal?: AbortSignal,
  ): Promise<Response> {
    let verifyParam: string | null = null
    if (plan === 'start-plan') {
      // start-plan：令牌是承重结构，不可降级为裸发。
      verifyParam = await this.acquireCaptchaForStartPlan()
    } else if (this.captchaService.mode === 'auto') {
      try {
        verifyParam = await this.captchaService.acquire()
      } catch {
        // auto 取不到（池冷启动中/上游禁用）→ 条件验证码允许无令牌首发
        verifyParam = this.captcha.peek()
      }
    } else {
      verifyParam = this.captcha.peek()
    }
    try {
      return await this.postMessages(credential, req, upstreamModel, verifyParam, plan, signal)
    } catch (err) {
      if (!(err instanceof ZCodeCaptchaUnavailableError)) throw err
      // 挑战重试的令牌来源按模式分流：
      //   auto  → happy-dom 求解池（亚毫秒命中 / 同步抢解 / 有界重试）
      //   manual → 单飞等待人工提交（授权页 /v1/captcha）
      // 两者都失败 → NEEDS_CAPTCHA，绝不裸发。
      let fresh: string | null = null
      if (this.captchaService.mode === 'auto') {
        try {
          fresh = await this.captchaService.acquire()
        } catch (autoErr) {
          this.opts.logger.warn('captcha.auto.miss', { error: (autoErr as Error).message })
        }
      }
      if (fresh === null) {
        const budget = Math.max(1, Math.min(this.opts.config.captchaWaitMs, deadlineRemainingMs(req)))
        try {
          fresh = await this.captcha.waitForToken(budget)
        } catch {
          throw errors.needsCaptcha(
            'zcode captcha token unavailable; complete the verification at GET /v1/captcha and submit it, then retry',
          )
        }
      }
      return this.postMessages(credential, req, upstreamModel, fresh, plan, signal)
    }
  }

  /**
   * start-plan 的令牌获取：优先自动求解，其次是缓存/人工交接。
   *
   * 自动求解在此路径默认开启（`ZCODE_CAPTCHA_MODE=off` 才关闭），因为
   * start-plan 没有"裸发"这个合法降级形态 —— 没有令牌就没有请求。
   */
  private async acquireCaptchaForStartPlan(): Promise<string> {
    if (this.captchaService.mode !== 'off') {
      try {
        return await this.captchaService.acquire()
      } catch (err) {
        this.opts.logger.warn('captcha.start_plan.acquire_failed', { error: (err as Error).message })
      }
    }
    const cached = this.captcha.peek()
    if (cached) return cached
    // 最后一条路：等人工在 /v1/captcha 提交（manual 部署与求解失败时的兜底）。
    const budget = Math.max(1, Math.min(this.opts.config.captchaWaitMs, 60_000))
    try {
      return await this.captcha.waitForToken(budget)
    } catch {
      throw errors.needsCaptcha(
        'start-plan requires a captcha token on every request; complete the verification at GET /v1/captcha and retry',
      )
    }
  }

  // ── usage metering ────────────────────────────────────
  /**
   * Add the tokens one chat response reported to the account's ledger.
   *
   * Upstream's billing payload exposes only the plan grant and there is no
   * usage endpoint, so remaining quota is derived from what this extension
   * actually served. Entries are keyed per plan window (`ends_at`) so a new
   * campaign starts from zero instead of inheriting the previous window's spend.
   */
  private recordUsage(accountId: string, usage: { promptTokens?: number; completionTokens?: number } | undefined): void {
    const total = (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0)
    if (!Number.isFinite(total) || total <= 0) return
    const key = usageKey(accountId, this.usageWindowOf(accountId))
    const previous = Number(this.opts.store.kvGet(key) ?? '0')
    const next = (Number.isFinite(previous) ? previous : 0) + total
    this.opts.store.kvSet(key, String(next))
    this.opts.logger.info('usage.metered', { account_id: accountId, tokens: total, total: next })
  }

  /** Tokens metered for the account's current plan window, or null if none yet. */
  private meteredUsage(accountId: string): number | null {
    const raw = this.opts.store.kvGet(usageKey(accountId, this.usageWindowOf(accountId)))
    if (raw === undefined || raw === '') return null
    const value = Number(raw)
    return Number.isFinite(value) ? value : null
  }

  /** 当前 captcha region：环境变量覆盖优先，否则用缓存值/内置默认值。 */
  private captchaRegion(): string | null {
    if (this.opts.config.captchaRegion) return this.opts.config.captchaRegion
    return this.captcha.region()
  }

  /**
   * Account's plan mode. Cached from the last billing refresh; unknown accounts
   * default to coding-plan (the historically supported mode) so a first request
   * never waits on a billing call.
   */
  private planOf(accountId: string): ZCodePlan {
    const stored = this.opts.store.kvGet(planKey(accountId))
    return stored === 'start-plan' ? 'start-plan' : 'coding-plan'
  }

  /** Plan window the metered usage belongs to (set by the last billing read). */
  private usageWindowOf(accountId: string): string {
    return this.opts.store.kvGet(windowKey(accountId)) ?? 'unknown'
  }

  /**
   * Make sure the account's plan is known before shaping a request.
   *
   * Unknown accounts used to default to coding-plan, which loses the first
   * request of every trial account (upstream 3012). Probing is single-flight
   * per account and best-effort: if billing is unreachable the request still
   * proceeds with the cached/default plan, and the normal quota scan retries.
   */
  private async ensurePlanKnown(accountId: string): Promise<void> {
    if (this.opts.store.kvGet(planKey(accountId)) !== undefined) return
    const existing = this.planProbes.get(accountId)
    if (existing) return existing
    const attempt = this.probePlan(accountId).finally(() => this.planProbes.delete(accountId))
    this.planProbes.set(accountId, attempt)
    return attempt
  }

  private async probePlan(accountId: string): Promise<void> {
    const credential = this.opts.store.getCredential(accountId)
    if (!credential || !hasUsableCredential(credential)) return
    try {
      const raw = await fetchQuotaRaw(credential, this.fetcher, this.apiBase, this.meteredUsage(accountId))
      this.rememberPlan(accountId, raw)
    } catch (err) {
      this.opts.logger.warn('plan.probe.failed', { account_id: accountId, error: (err as Error).message })
    }
  }

  /** Persist the plan + usage window a billing read proved. */
  private rememberPlan(accountId: string, raw: Awaited<ReturnType<typeof fetchQuotaRaw>>): void {
    const detected = detectPlanFromBilling(raw.billing)
    if (detected) this.opts.store.kvSet(planKey(accountId), detected)
    if (raw.usageWindow) this.opts.store.kvSet(windowKey(accountId), raw.usageWindow)
  }

  /** Client version the upstream sees; configurable so a bump needs no rebuild. */
  private appVersion(): string {
    return this.opts.config.appVersion
  }

  /**
   * Captcha token for the claim plane (same gate the chat path uses).
   * Throws when no token can be produced — the scheduler treats that as a
   * `captcha` failure and backs off rather than claiming bare.
   */
  async getClaimCaptchaToken(): Promise<{ verifyParam: string; region?: string }> {
    const token = await this.acquireCaptchaForStartPlan()
    const region = this.captchaRegion()
    return region ? { verifyParam: token, region } : { verifyParam: token }
  }

  async chat(req: ExtensionChatRequest, ctx: ChatRuntimeContext): Promise<ChatResult> {
    const credential = this.requireCredential(ctx.accountId)
    const upstreamModel = MODEL_NAME_MAP[bareModel(req.model)] ?? bareModel(req.model)
    // A brand-new account has no plan cache yet. Shape the request only after
    // the plan is known — sending coding-plan shape for a start-plan account is
    // rejected with 3012 and the request would be lost.
    await this.ensurePlanKnown(ctx.accountId)
    const plan = this.planOf(ctx.accountId)
    if (!modelAllowedForPlan(plan, bareModel(req.model))) {
      throw errors.modelNotAllowed(
        `account ${ctx.accountId} is on ${plan}; model ${bareModel(req.model)} is not entitled`,
        { detail: { plan, model: bareModel(req.model) } },
      )
    }
    try {
      const response = await this.sendWithRetry(credential, { ...req, stream: false }, upstreamModel, plan, ctx.signal)
      let payload: Record<string, unknown>
      try {
        payload = (await response.json()) as Record<string, unknown>
      } catch {
        throw errors.emptyResponse('zcode: non-JSON response body')
      }
      const result = fromAnthropicResponse(payload)
      this.recordUsage(ctx.accountId, result.usage)
      return result
    } catch (err) {
      throw toProtocol(err)
    }
  }

  async *chatStream(req: ExtensionChatRequest, ctx: ChatRuntimeContext): AsyncIterable<ChatChunk> {
    const credential = this.requireCredential(ctx.accountId)
    const upstreamModel = MODEL_NAME_MAP[bareModel(req.model)] ?? bareModel(req.model)
    await this.ensurePlanKnown(ctx.accountId)
    const plan = this.planOf(ctx.accountId)
    if (!modelAllowedForPlan(plan, bareModel(req.model))) {
      throw errors.modelNotAllowed(
        `account ${ctx.accountId} is on ${plan}; model ${bareModel(req.model)} is not entitled`,
        { detail: { plan, model: bareModel(req.model) } },
      )
    }
    let response: Response
    try {
      response = await this.sendWithRetry(credential, { ...req, stream: true }, upstreamModel, plan, ctx.signal)
    } catch (err) {
      throw toProtocol(err)
    }
    if (!response.body) throw errors.emptyResponse('zcode: empty response body')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let sawFinish = false
    // Anthropic streams report input tokens once on message_start and output
    // tokens cumulatively on later events. Track both per request and meter a
    // single total when the stream ends (or is aborted with partial data).
    const streamUsage = { promptTokens: 0, completionTokens: 0 }
    try {
      for (;;) {
        if (ctx.signal?.aborted) throw errors.transport('request cancelled locally')
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index = buffer.indexOf('\n')
        while (index >= 0) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (line.startsWith('data:')) {
            const payload = line.slice(5).trim()
            if (payload !== '' && payload !== '[DONE]') {
              try {
                const event = JSON.parse(payload) as Record<string, unknown>
                const chunk = anthropicEventToChunk(event)
                if (chunk) {
                  if (chunk.finishReason) sawFinish = true
                  if (chunk.usage) mergeUsage(streamUsage, chunk.usage)
                  yield chunk
                }
              } catch (err) {
                if (err instanceof ProtocolError) throw err
                if (err instanceof ZCodeCaptchaUnavailableError) throw errors.needsCaptcha(err.message)
              }
            }
          }
          index = buffer.indexOf('\n')
        }
      }
    } finally {
      reader.cancel().catch(() => undefined)
      this.recordUsage(ctx.accountId, {
        promptTokens: streamUsage.promptTokens,
        completionTokens: streamUsage.completionTokens,
      })
    }
    if (!sawFinish) yield { text: '', finishReason: 'stop' }
  }

  private requireCredential(accountId: string): ZCodeCredentialRecord {
    const row = this.opts.store.getAccount(accountId)
    if (!row) throw errors.terminal(`unknown account ${accountId}`, { responseStatus: 404 })
    if (!row.enabled) throw errors.authInvalid(`account ${accountId} is disabled`, { httpStatus: 409 })
    const credential = this.opts.store.getCredential(accountId)
    if (!credential || !hasUsableCredential(credential)) {
      throw errors.authInvalid(`account ${accountId} has no usable credential`)
    }
    return credential
  }

  // ── 账号生命周期 ──────────────────────────────────────
  async createAccount(input: { accountId?: string; displayName?: string }): Promise<CreateAccountResponse> {
    const accountId = input.accountId ?? fallbackAccountId()
    // 预占会话槽：beginLogin 在下一段（router 侧 oauth 流程）填充。
    // 这里先落 pending 行，保证 account id 在 extension 侧可寻址。
    this.opts.store.createPendingAccount({
      id: accountId,
      provider_id: 'zcode',
      display_name: input.displayName,
      auth_started_at: Date.now(),
    })
    return {
      accountId,
      status: 'pending',
      authorizationUrl: null,
      expiresIn: Math.round(LOGIN_TTL_MS / 1000),
      pollInterval: 2,
    }
  }

  /**
   * 启动 OAuth CLI 流程（POST /v1/accounts/:id/login）。
   * zcode 的登录是「CLI init → 浏览器授权 → poll」两段式，
   * 与 workbuddycn 的一次性 authorizationUrl 不同：init 在这里发生，
   * authorizeUrl 存到账号行上，由 GET /v1/accounts/:id 返回。
   */
  async beginLogin(accountId: string): Promise<{ authorizeUrl: string; expiresIn: number; pollInterval: number }> {
    const row = this.opts.store.getAccount(accountId)
    if (!row) throw errors.terminal(`unknown account ${accountId}`, { responseStatus: 404 })
    const { startOAuth, randomPollToken } = await import('./upstream-auth.js')
    const pollToken = randomPollToken()
    const flow = await startOAuth(pollToken, this.fetcher, undefined, this.apiBase)
    this.sessions.set(accountId, { flowId: flow.flowId, pollToken, startedAt: Date.now() })
    this.opts.store.createPendingAccount({
      id: accountId,
      provider_id: 'zcode',
      display_name: row.display_name,
      auth_state: flow.flowId,
      auth_url: flow.authorizeUrl,
      auth_started_at: Date.now(),
    })
    const expiresIn = flow.expiresAt
      ? Math.max(30, Math.min(600, Math.round((flow.expiresAt - Date.now()) / 1000)))
      : Math.round(LOGIN_TTL_MS / 1000)
    return { authorizeUrl: flow.authorizeUrl, expiresIn, pollInterval: flow.pollInterval ?? 2 }
  }

  async listAccounts(): Promise<ExtensionAccount[]> {
    return this.opts.store.listAccounts().map((row) => this.project(row))
  }

  async getAccount(accountId: string): Promise<ExtensionAccount | undefined> {
    const row = this.opts.store.getAccount(accountId)
    if (!row) return undefined
    if (row.status === 'pending' && row.auth_state) {
      await this.advanceLoginOnce(accountId)
    }
    const refreshed = this.opts.store.getAccount(accountId) ?? row
    return this.project(refreshed)
  }

  /**
   * 登录轮询单飞：并发 GET /v1/accounts/:id 只触发一次上游 poll。
   * 与 refresh 单飞同构（zcode 的 pollOAuth 自带 429/5xx 重试，这里防的是并发重复）。
   */
  private advanceLoginOnce(accountId: string): Promise<void> {
    const existing = this.loginInFlight.get(accountId)
    if (existing) return existing
    const attempt = this.advanceLogin(accountId).finally(() => this.loginInFlight.delete(accountId))
    this.loginInFlight.set(accountId, attempt)
    return attempt
  }

  private async advanceLogin(accountId: string): Promise<void> {
    const row = this.opts.store.getAccount(accountId)
    if (!row?.auth_state) return
    const startedAt = row.auth_started_at ?? Date.now()
    if (Date.now() - startedAt > LOGIN_TTL_MS) {
      this.opts.store.setAccountStatus(accountId, 'auth_failed', 'login timed out')
      this.opts.store.setAccountLoginMeta(accountId, undefined, undefined)
      this.sessions.delete(accountId)
      return
    }
    const session = this.sessions.get(accountId)
    if (!session) {
      // 进程重启后内存会话丢失 —— 无法继续 poll，标记需要重新登录
      this.opts.store.setAccountStatus(accountId, 'auth_failed', 'login session lost (restart); re-login required')
      this.opts.store.setAccountLoginMeta(accountId, undefined, undefined)
      return
    }
    const { pollOAuth, ZCodePollRateLimitedError } = await import('./upstream-auth.js')
    let result
    try {
      result = await pollOAuth(session.flowId, session.pollToken, this.fetcher, undefined, { baseUrl: this.apiBase })
    } catch (err) {
      if (err instanceof ZCodePollRateLimitedError) return // 瞬时限流：保持 pending
      const pe = toProtocol(err)
      if (pe.kind === 'AUTH_INVALID' || pe.kind === 'TERMINAL') {
        this.opts.store.setAccountStatus(accountId, 'auth_failed', pe.message)
        this.opts.store.setAccountLoginMeta(accountId, undefined, undefined)
        this.sessions.delete(accountId)
      }
      return
    }
    if (!result.ready) return
    const credential: ZCodeCredentialRecord = {
      jwt_token: result.jwtToken,
      oauth_access_token: result.accessToken,
      nickname: result.nickname,
    }
    this.opts.store.saveCredential(accountId, credential)
    this.opts.store.setAccountStatus(accountId, 'active')
    this.opts.store.setAccountLoginMeta(accountId, undefined, undefined)
    if (result.nickname) this.opts.store.setDisplayName(accountId, result.nickname)
    this.sessions.delete(accountId)
    this.opts.logger.info('login.success', { account_id: accountId })
    // A freshly logged-in account has no claim yet; start its scheduler now
    // rather than waiting for the next restart.
    this.autoClaim?.startAccount(this.opts.store.getAccount(accountId)!)
  }

  /** import 模式：运维者直接粘贴 jwt_token / api_key（幂等，可覆盖） */
  async importCredential(accountId: string, payload: unknown): Promise<{ accepted: boolean; status: AccountStatus }> {
    const row = this.opts.store.getAccount(accountId)
    if (!row) throw errors.terminal(`unknown account ${accountId}`, { responseStatus: 404 })
    const record = (payload ?? {}) as Record<string, unknown>
    const pick = (...keys: string[]): string | undefined => {
      for (const key of keys) {
        const value = record[key]
        if (typeof value === 'string' && value.trim().length > 0) return value.trim()
      }
      return undefined
    }
    const credential: ZCodeCredentialRecord = {
      jwt_token: pick('jwt_token', 'jwtToken', 'zcodejwttoken', 'zai_token'),
      api_key: pick('api_key', 'apiKey'),
      oauth_access_token: pick('oauth_access_token', 'access_token'),
      oauth_refresh_token: pick('oauth_refresh_token', 'refresh_token'),
      nickname: pick('nickname'),
    }
    if (!hasUsableCredential(credential)) {
      throw errors.terminal('zcode credential needs jwt_token/zcodejwttoken or api_key', { responseStatus: 422 })
    }
    this.opts.store.saveCredential(accountId, credential)
    this.opts.store.setAccountStatus(accountId, 'active')
    if (credential.nickname) this.opts.store.setDisplayName(accountId, credential.nickname)
    // A credential imported at runtime must start claiming now, not after the
    // next process restart. Replace any previous scheduler so a swapped JWT is
    // picked up by the new closure.
    this.autoClaim?.stopAccount(accountId)
    this.autoClaim?.startAccount(this.opts.store.getAccount(accountId)!)
    return { accepted: true, status: 'active' }
  }

  /**
   * re-enable 状态机（修复点 1）：
   *   - disable → 恒为 disabled；
   *   - enable → 有可用凭据恢复 active；无凭据才回 pending。
   * workbuddycn 的版本把有凭据的账号打成 pending 且无人推进，账号就此卡死。
   */
  async setEnabled(accountId: string, enabled: boolean): Promise<{ accepted: boolean; status: AccountStatus }> {
    const row = this.opts.store.getAccount(accountId)
    if (!row) throw errors.terminal(`unknown account ${accountId}`, { responseStatus: 404 })
    this.opts.store.setAccountEnabled(accountId, enabled)
    let status: AccountStatus
    if (!enabled) {
      status = 'disabled'
    } else if (hasUsableCredential(this.opts.store.getCredential(accountId))) {
      status = 'active'
    } else {
      status = 'pending'
    }
    this.opts.store.setAccountStatus(accountId, status)
    // Keep the claim scheduler aligned with the operator's decision; otherwise
    // a disabled account keeps claiming on its timer and a re-enabled one
    // never resumes until a restart.
    if (enabled) {
      const refreshed = this.opts.store.getAccount(accountId)
      if (refreshed) this.autoClaim?.startAccount(refreshed)
    } else {
      this.autoClaim?.stopAccount(accountId)
    }
    return { accepted: true, status }
  }

  /** ZCode 凭据静态：无刷新端点，refresh 仅做健康检查语义 */
  async refresh(accountId: string): Promise<{ status: AccountStatus; refreshed: boolean; error: string | null }> {
    const row = this.opts.store.getAccount(accountId)
    if (!row) throw errors.terminal(`unknown account ${accountId}`, { responseStatus: 404 })
    const credential = this.opts.store.getCredential(accountId)
    if (!credential || !hasUsableCredential(credential)) {
      this.opts.store.setAccountStatus(accountId, 'auth_failed', 'no credential')
      return { status: 'auth_failed', refreshed: false, error: 'no credential' }
    }
    // 用配额端点做一次轻量健康检查（不改变凭据）
    try {
      const quota = await fetchQuotaRaw(credential, this.fetcher, this.apiBase, this.meteredUsage(accountId))
      this.rememberPlan(accountId, quota)
      const status: AccountStatus = 'active'
      this.opts.store.setAccountStatus(accountId, status)
      return { status, refreshed: false, error: null }
    } catch (err) {
      const pe = toProtocol(err)
      if (pe.kind === 'AUTH_INVALID') {
        this.opts.store.setAccountStatus(accountId, 'auth_failed', pe.message)
        return { status: 'auth_failed', refreshed: false, error: pe.message }
      }
      return { status: row.status, refreshed: false, error: pe.message }
    }
  }

  async deleteAccount(accountId: string): Promise<void> {
    this.sessions.delete(accountId)
    this.autoClaim?.stopAccount(accountId)
    this.opts.store.deleteAccount(accountId)
    this.opts.logger.info('account.delete', { account_id: accountId })
  }

  // ── models / quota ────────────────────────────────────
  async models(accountId: string): Promise<{ models: ProtocolModelInfo[]; source: string }> {
    const cached = this.opts.store.getModelCache(modelCacheKey(accountId, this.planOf(accountId)))
    if (cached && Date.now() - cached.fetchedAt < MODEL_TTL_MS) {
      try {
        return { models: JSON.parse(cached.payload) as ProtocolModelInfo[], source: 'cached' }
      } catch {
        /* fall through to static */
      }
    }
    // zcode 无公开模型发现端点：内置静态目录（与 Core 内置适配器一致），
    // 但缓存按账号写，未来接发现端点时不同账号的目录不会互相覆盖。
    // An account only publishes the models its plan can actually call, so the
    // Core pool never routes a paid model to a trial-only account.
    const allowed = PLAN_MODELS[this.planOf(accountId)]
    const models = ZCODE_MODELS.filter((m) => allowed.includes(m.id)).map((m) => ({
      id: m.id,
      name: m.name,
      capabilities: { vision: false, toolCall: true, streaming: true },
    }))
    this.opts.store.putModelCache(modelCacheKey(accountId, this.planOf(accountId)), JSON.stringify(models))
    return { models, source: 'static' }
  }

  async quota(accountId: string, preferCache = false): Promise<QuotaSnapshotV1> {
    const row = this.opts.store.getAccount(accountId)
    if (!row) throw errors.terminal(`unknown account ${accountId}`, { responseStatus: 404 })
    const now = Date.now()
    if (preferCache) {
      const cached = this.opts.store.getQuotaCache(accountId)
      if (cached && now - cached.fetchedAt < QUOTA_TTL_MS) {
        try {
          return JSON.parse(cached.payload) as QuotaSnapshotV1
        } catch {
          /* fall through */
        }
      }
    }
    const credential = this.opts.store.getCredential(accountId)
    if (!credential || !hasUsableCredential(credential)) {
      throw errors.authInvalid(`account ${accountId} has no usable credential`)
    }
    const raw = await fetchQuotaRaw(credential, this.fetcher, this.apiBase, this.meteredUsage(accountId))
    // The billing payload is also the only authoritative source for the
    // account's plan mode; persist it so chat requests can shape themselves
    // without paying for a billing round-trip.
    this.rememberPlan(accountId, raw)
    const snapshot: QuotaSnapshotV1 = {
      accountId,
      checkedAt: new Date(raw.lastUpdatedAt).toISOString(),
      // `remaining` derived from locally metered tokens is an estimate, even
      // when the grant total itself came from upstream.
      source: raw.known && raw.remainingSource !== 'local-estimate' ? 'authoritative' : 'estimate',
      resources: [
        {
          id: 'coding-plan',
          kind: 'tokens',
          unit: 'requests',
          // 声明式契约：缺失数据保持缺失（null），不伪造 0
          remaining: raw.remaining,
          total: raw.total,
          used: null,
          resetAt: raw.resetAt ? new Date(raw.resetAt).toISOString() : null,
          // A locally estimated remaining must not flip the account to
          // `exhausted` (that status gates routing in Core). Only an upstream
          // counter may claim exhaustion; a local estimate is advisory.
          status: statusOf(raw, raw.remainingSource),
        },
      ],
    }
    if (raw.known) this.opts.store.putQuotaCache(accountId, JSON.stringify(snapshot))
    return snapshot
  }

  private project(row: AccountRow): ExtensionAccount {
    const credential = this.opts.store.getCredential(row.id)
    const plan = this.planOf(row.id)
    const metadata: Record<string, unknown> = {
      credentialKind: credential?.jwt_token ? 'jwt_token' : credential?.api_key ? 'api_key' : 'none',
      authUrl: row.auth_url ?? null,
      // Account-scoped model entitlement: Core's pool filters candidates with
      // `models` and skips an account whose plan cannot serve the request.
      plan,
      models: [...PLAN_MODELS[plan]],
    }
    return {
      accountId: row.id,
      providerId: 'zcode',
      displayName: row.display_name ?? row.id,
      status: row.status,
      manualAction: null,
      quota: null,
      lastError: row.last_error ?? null,
      lastSuccessAt: row.last_success_at ?? null,
      lastFailureAt: row.last_failure_at ?? null,
      metadata,
    }
  }
}

// ── helpers ───────────────────────────────────────────────

function statusOf(
  raw: { known: boolean; remaining: number | null; total: number | null },
  remainingSource: 'upstream' | 'local-estimate' | null,
): 'ok' | 'low' | 'exhausted' | 'unknown' {
  if (!raw.known) return 'unknown'
  if (raw.remaining === null || raw.total === null || raw.total <= 0) return 'ok'
  if (raw.remaining <= 0) {
    // Only upstream can state "nothing left"; our own ledger cannot see other
    // clients, so an estimate reports `low` instead of parking the account.
    return remainingSource === 'upstream' ? 'exhausted' : 'low'
  }
  if (raw.remaining / raw.total < 0.15) return 'low'
  return 'ok'
}

function fallbackAccountId(): string {
  return `zcode-${Math.random().toString(16).slice(2, 10)}`
}

function deadlineRemainingMs(req: ExtensionChatRequest): number {
  return req.deadlineMs - Date.now()
}

/** 上游挑战检测：403 + verify-param 头变体；400 + {"code":3007} 体变体 */
async function detectChallenge(response: Response): Promise<string | null> {
  const header = response.headers.get('x-aliyun-captcha-verify-param')
  if (header && header.trim().length > 0) return 'header'
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('text/event-stream')) return null
  try {
    const text = (await response.clone().text()).slice(0, 64 * 1024)
    if (text.includes('"code":3007') || text.includes('"code": 3007')) return 'in_body_3007'
  } catch {
    /* body 不可读 */
  }
  return null
}

async function toUpstreamError(response: Response): Promise<ProtocolError> {
  let text = ''
  try {
    text = (await response.clone().text()).slice(0, 300)
  } catch {
    /* ignore */
  }
  const lower = text.toLowerCase()
  if (response.status === 401) return errors.authInvalid(`zcode auth error: ${text}`, { httpStatus: 401 })
  if (response.status === 403) return errors.authInvalid(`zcode forbidden: ${text}`, { httpStatus: 403 })
  if (response.status === 429) return errors.rateLimit(`zcode rate limited: ${text}`, { httpStatus: 429 })
  if (lower.includes('balance') || lower.includes('quota') || lower.includes('insufficient')) {
    return errors.quotaExhausted(`zcode quota exhausted: ${text}`, { httpStatus: response.status })
  }
  if (response.status >= 500) return errors.upstream5xx(`zcode upstream ${response.status}`, { httpStatus: response.status })
  return errors.terminal(`zcode HTTP ${response.status}: ${text}`, { httpStatus: response.status })
}

function toProtocol(error: unknown): ProtocolError {  if (error instanceof ProtocolError) return error
  if (error instanceof ZCodeCaptchaUnavailableError) {
    return errors.needsCaptcha(`zcode requires a captcha token (${error.kind}); complete the verification at GET /v1/captcha and submit it`)
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/timeout|abort/i.test(message)) return errors.timeout(message)
  return errors.transport(message)
}

/** kv key holding an account's detected plan mode. */
function planKey(accountId: string): string {
  return `plan:${accountId}`
}

/**
 * kv key holding the tokens this extension served for an account. Scoped by
 * the current plan window so a new campaign starts fresh.
 */
/** kv key holding the plan-window identity the ledger is scoped to. */
function windowKey(accountId: string): string {
  return `plan:window:${accountId}`
}

/**
 * Tokens this extension served for an account inside ONE plan window.
 *
 * The window id comes from the billing payload (active plan ids + end instant),
 * so a new campaign starts from zero instead of inheriting the previous
 * window's spend. Legacy unscoped entries are not reused: an unknown window is
 * a distinct bucket, never silently folded into the current one.
 */
function usageKey(accountId: string, window: string): string {
  return `usage:tokens:${accountId}:${window}`
}

/** Model cache is plan-scoped: the same account's catalog changes with its plan. */
function modelCacheKey(accountId: string, plan: ZCodePlan): string {
  return `${accountId}:${plan}`
}



// ── 客户端身份常量 ─────────────────────────────────────────
/**
 * SDK suffix the anthropic client merges into the UA on LLM calls.
 *
 * The app version itself is configuration (`ZCODE_APP_VERSION`, default in
 * `util/config.ts`): the edge validates it and rejects outdated clients with
 * 3012, so it must be bumpable without a rebuild.
 */
const ANTHROPIC_SDK_UA = 'ai-sdk/anthropic/3.0.81'

/** `X-Os-Category` value, mirroring the client's platform mapping. */
function osCategory(): string {
  switch (process.platform) {
    case 'darwin': return 'macos'
    case 'win32': return 'windows'
    default: return process.platform === 'linux' ? 'linux' : 'unknown'
  }
}
