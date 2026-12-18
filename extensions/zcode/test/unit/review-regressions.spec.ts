/**
 * Regressions for the ZCode review findings (offline fake upstream).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startHarness, type HarnessResult } from './helpers.js'
import { startApp } from '../../src/index.js'
import { Store } from '../../src/storage/store.js'
import { loadConfig } from '../../src/util/config.js'
import { Logger } from '../../src/util/logger.js'
import { extractTokenUsage } from '../../src/provider/zcode/anthropic.js'
import { createClaimClient } from '../../src/provider/zcode/claim/client.js'
import { fetchQuotaRaw } from '../../src/provider/zcode/upstream-quota.js'
import { AutoClaimRuntime } from '../../src/provider/zcode/claim/runtime.js'
import { sanitizeRuntime } from '../../../../dist/manager/policy.js'
import { MANIFEST } from '../../src/protocol/manifest.js'

const START_PLAN_BILLING = {
  plans: [{
    plan_id: 'zcode-v3-start-plan-wk-1120',
    name: 'ZCODE WEEKEND BUILD',
    status: 'active',
    ends_at: 1_900_000_000,
    entitlements: [{ grant_units: 1_000 }],
  }],
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

let h: HarnessResult

beforeEach(async () => {
  h = await startHarness({ config: { captchaMode: 'manual' } })
})

afterEach(async () => {
  if (h) await h.close()
})

async function submitCaptcha(harness: HarnessResult, token = 'v'.repeat(300)): Promise<void> {
  expect((await harness.request('POST', '/v1/captcha', { verify_param: token })).status).toBe(200)
}

describe('plan is known before the first chat', () => {
  it('shapes a brand-new start-plan account correctly without a manual quota read', async () => {
    await h.request('POST', '/v1/accounts', { accountId: 'fresh-trial' })
    await h.request('POST', '/v1/accounts/fresh-trial/import-credential', { jwt_token: 'jwt-trial' })
    h.fake.behaviour.quotaPayload = START_PLAN_BILLING
    await submitCaptcha(h)

    const res = await h.request('POST', '/v1/chat', {
      accountId: 'fresh-trial',
      model: 'glm-5.3-flash',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    })
    expect(res.status).toBe(200)
    const body = h.fake.lastChatBody as Record<string, unknown>
    expect(Array.isArray(body.system)).toBe(true)
    expect(body.metadata).toBeDefined()
  })

  it('refuses a model outside the account plan with MODEL_NOT_ALLOWED', async () => {
    await h.request('POST', '/v1/accounts', { accountId: 'trial-model' })
    await h.request('POST', '/v1/accounts/trial-model/import-credential', { jwt_token: 'jwt-trial-model' })
    h.fake.behaviour.quotaPayload = START_PLAN_BILLING
    await submitCaptcha(h)

    const res = await h.request('POST', '/v1/chat', {
      accountId: 'trial-model',
      model: 'glm-5.2',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { kind: string } }
    expect(body.error.kind).toBe('MODEL_NOT_ALLOWED')
  })

  it('publishes only the plan-entitled models on the account projection', async () => {
    await h.request('POST', '/v1/accounts', { accountId: 'trial-models' })
    await h.request('POST', '/v1/accounts/trial-models/import-credential', { jwt_token: 'jwt-trial-models' })
    h.fake.behaviour.quotaPayload = START_PLAN_BILLING
    await h.request('GET', '/v1/accounts/trial-models/quota')

    const detail = await h.request('GET', '/v1/accounts/trial-models')
    const account = ((await detail.json()) as {
      account: { metadata: { plan: string; models: string[] } }
    }).account
    expect(account.metadata.plan).toBe('start-plan')
    expect(account.metadata.models).toEqual(['glm-5.3-flash'])
  })
})

describe('usage metering', () => {
  it('counts streamed input and output tokens once', () => {
    const usage = extractTokenUsage([
      { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    ])
    expect(usage).toEqual({ promptTokens: 3, completionTokens: 2 })
  })

  it('scopes the ledger to the plan window and marks a derived remaining as estimate', async () => {
    let endsAt = 1_900_000_000
    const fetcher = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      if (path.endsWith('/billing/current')) {
        return json({ code: 0, data: { plans: [{ ...START_PLAN_BILLING.plans[0], ends_at: endsAt }] } })
      }
      if (path.endsWith('/billing/balance')) return json({ code: 0, data: {} })
      throw new Error(`unexpected ${path}`)
    }) as typeof fetch

    const first = await fetchQuotaRaw({ jwt_token: 'jwt' }, fetcher, 'https://ext.local/api/v1', 50)
    expect(first.remaining).toBe(950)
    expect(first.remainingSource).toBe('local-estimate')
    const firstWindow = first.usageWindow

    endsAt += 86_400
    const next = await fetchQuotaRaw({ jwt_token: 'jwt' }, fetcher, 'https://ext.local/api/v1', 50)
    expect(next.usageWindow).not.toBe(firstWindow)
  })

  it('picks the latest ends_at across plans in a single unit', async () => {
    const fetcher = (async () => json({ data: { plans: [
      { status: 'active', ends_at: 1_900_000_000, entitlements: [{ grant_units: 10 }] },
      { status: 'active', ends_at: 2_000_000_000, entitlements: [{ grant_units: 20 }] },
    ] } })) as typeof fetch
    const raw = await fetchQuotaRaw({ jwt_token: 'jwt' }, fetcher, 'https://ext.local/api/v1')
    expect(raw.total).toBe(30)
    expect(raw.resetAt).toBe(2_000_000_000_000)
  })
})

describe('claim scheduler lifecycle', () => {
  function claimFetch(calls: string[]): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      calls.push(path)
      if (path.endsWith('/billing/preview')) {
        return json({ code: 0, data: { plans: [{ plan_id: 'p1', name: 'P', priority: 1, entitlements: [] }] } })
      }
      if (path.endsWith('/marketing/touch')) return json({ code: 0, data: { deliveries: [] } })
      if (path.endsWith('/billing/claim')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { plan_id?: string }
        return json({ code: 0, data: { plan: { plan_id: body.plan_id, ends_at: Math.floor(Date.now() / 1000) + 3600 } } })
      }
      throw new Error(`unexpected ${path}`)
    }) as typeof fetch
  }

  it('does not claim for an account that is disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zcode-claim-enable-'))
    const store = new Store(dir)
    const calls: string[] = []
    try {
      store.createPendingAccount({ id: 'acct', provider_id: 'zcode' })
      store.saveCredential('acct', { jwt_token: 'jwt' })
      store.setAccountStatus('acct', 'active')
      store.setAccountEnabled('acct', false)

      const runtime = new AutoClaimRuntime({
        config: { ...loadConfig({}), autoClaimPollMs: 60_000, autoClaimCooldownMs: 60_000 },
        store,
        logger: new Logger('error'),
        getCaptchaToken: async () => ({ verifyParam: 'token' }),
        fetcher: claimFetch(calls),
      })
      runtime.startAll()
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(calls.filter((p) => p.endsWith('/billing/claim'))).toHaveLength(0)
      runtime.stopAll()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('forwards the requested plan id through claimOnce', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zcode-claim-plan-'))
    const store = new Store(dir)
    try {
      store.createPendingAccount({ id: 'acct', provider_id: 'zcode' })
      store.saveCredential('acct', { jwt_token: 'jwt' })
      store.setAccountStatus('acct', 'active')
      const bodies: string[] = []
      const runtime = new AutoClaimRuntime({
        config: loadConfig({}),
        store,
        logger: new Logger('error'),
        getCaptchaToken: async () => ({ verifyParam: 'token' }),
        fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = new URL(String(input)).pathname
          if (path.endsWith('/billing/claim')) {
            bodies.push(String(init?.body ?? ''))
            return json({ code: 0, data: { plan: { plan_id: 'operator-plan', ends_at: 1_900_000_000 } } })
          }
          return json({ code: 0, data: { plans: [] } })
        }) as typeof fetch,
      })
      const outcome = await runtime.claimOnce('acct', 'operator-plan')
      expect(outcome).toMatchObject({ ok: true, planId: 'operator-plan' })
      expect(JSON.parse(bodies[0]!)).toEqual({ plan_id: 'operator-plan' })
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('optional faces and shutdown', () => {
  it('keeps the preview plans when the optional marketing face fails', async () => {
    const client = createClaimClient({
      origin: 'https://zcode.z.ai',
      jwt: 'jwt',
      appVersion: '3.19.1',
      platform: 'linux-x64',
      deviceMid: 'device',
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (String(input).includes('/marketing/')) throw new Error('marketing timeout')
        return json({ code: 0, data: { plans: [{ plan_id: 'preview-only', priority: 5 }] } })
      }) as typeof fetch,
    })
    const plans = await client.listPlans()
    expect(plans.map((plan) => plan.planId)).toEqual(['preview-only'])
  })

  it('stops the claim timers on close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zcode-close-'))
    const store = new Store(join(dir, 'data'))
    let app: Awaited<ReturnType<typeof startApp>> | undefined
    try {
      store.createPendingAccount({ id: 'acct', provider_id: 'zcode' })
      store.saveCredential('acct', { jwt_token: 'jwt' })
      store.setAccountStatus('acct', 'active')
      app = await startApp(
        {
          ...loadConfig({ ZCODE_AUTO_CLAIM: '1' }),
          port: 0,
          host: '127.0.0.1',
          autoClaim: true,
          autoClaimPollMs: 300_000,
          autoClaimCooldownMs: 300_000,
        },
        {
          store,
          fetcher: (async (input: RequestInfo | URL) => {
            const path = new URL(String(input)).pathname
            if (path.endsWith('/billing/preview')) return json({ code: 0, data: { plans: [] } })
            if (path.endsWith('/marketing/touch')) return json({ code: 0, data: { deliveries: [] } })
            throw new Error(`unexpected ${path}`)
          }) as typeof fetch,
        },
      )
      await new Promise((resolve) => setTimeout(resolve, 30))
      const runtime = app.provider.getAutoClaim()!
      await app.close()
      app = undefined
      expect(runtime.list().every((state) => state.running === false)).toBe(true)
    } finally {
      if (app) await app.close().catch(() => undefined)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('manager-declared configuration', () => {
  it('forwards the auto-claim and version switches to the container', () => {
    const spec = sanitizeRuntime({
      manifest: MANIFEST,
      image: { repo: 'local/gateway-extension-zcode', tag: '1.0.0' },
      injectedEnv: {},
      limits: {
        operatorEnv: {
          ZCODE_AUTO_CLAIM: '0',
          ZCODE_APP_VERSION: '9.9.9',
          ZCODE_CAPTCHA_MODE: 'manual',
        },
      },
    })
    expect(spec.env.ZCODE_AUTO_CLAIM).toBe('0')
    expect(spec.env.ZCODE_APP_VERSION).toBe('9.9.9')
    expect(spec.env.ZCODE_CAPTCHA_MODE).toBe('manual')
  })

  it('reads the injected environment instead of process.env', () => {
    expect(loadConfig({ ZCODE_AUTO_CLAIM: '0' } as NodeJS.ProcessEnv).autoClaim).toBe(false)
    expect(loadConfig({ ZCODE_AUTO_CLAIM: 'true' } as NodeJS.ProcessEnv).autoClaim).toBe(true)
    expect(loadConfig({ ZCODE_AUTO_CLAIM_POLL_MS: '5000' } as NodeJS.ProcessEnv).autoClaimPollMs).toBe(5_000)
    expect(loadConfig({ ZCODE_AUTO_CLAIM_POLL_MS: '-5' } as NodeJS.ProcessEnv).autoClaimPollMs).toBe(300_000)
  })
})
