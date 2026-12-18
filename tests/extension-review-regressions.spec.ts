/**
 * Regressions for review findings that span Core and the ZCode extension.
 *
 *  - one-shot login extensions (Loomy, workbuddycn) answer the optional
 *    second-phase probe with 404 and a body that carries no `httpStatus`;
 *  - an account not entitled to a model must make Core try the NEXT account;
 *  - `claim-plan` must honour a plan_id forwarded inside the action payload.
 */
import { describe, expect, it } from 'vitest'
import {
  buildRemoteProviders,
  RemoteExtensionClient,
} from '../src/protocol/extension/remote-provider.js'
import type { ExtensionManifest } from '../src/protocol/extension/manifest.js'
import type { Account, ChatChunk, ChatRequest, ChatResult, ModelEntry } from '../src/core/types.js'
import { UpstreamError } from '../src/core/errors/upstream-error.js'
import { MemoryStore } from '../src/store/memory-store.js'
import { CredentialCipher } from '../src/store/crypto.js'
import { ProviderRegistry } from '../src/core/registry/provider-registry.js'
import { ModelRouter } from '../src/core/router/model-router.js'
import { AccountPool } from '../src/core/pool/account-pool.js'
import { ChatService } from '../src/service/chat-service.js'
import { loadConfig } from '../src/config/index.js'
import type { Provider, ProviderCtx } from '../src/core/registry/provider.js'

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const MANIFEST = {
  apiVersion: '1.0',
  extension: { id: 'zcode', version: '1.0.0', displayName: 'ZCode', description: 'test', license: 'MIT' },
  runtime: { port: 8080, healthPath: '/health', env: [], volumes: [{ name: 'state', mountPath: '/data' }] },
  security: {
    permissions: { network: { domains: ['zcode.z.ai'] }, filesystem: 'named-volumes-only', capabilities: [], privileged: false },
  },
  providers: [
    {
      id: 'zcode',
      displayName: 'ZCode',
      protocol: 'anthropic-messages',
      capabilities: {
        supportsOAuth: true,
        supportsRefreshToken: false,
        supportsQuota: true,
        supportsCredits: false,
        supportsStreaming: true,
        supportsVision: false,
        supportsToolCall: true,
        supportsMultipleAccounts: true,
        needsCaptcha: true,
        loginMode: 'oauth',
        protocol: 'anthropic-messages',
      },
      actions: [
        { id: 'claim-plan', httpMethod: 'POST', title: 'Claim', mode: 'write', sideEffects: 'one-shot', ui: 'none' },
      ],
    },
  ],
} as unknown as ExtensionManifest

describe('one-shot login extensions', () => {
  it('keeps the create response when /login answers 404 without a protocol httpStatus', async () => {
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'POST' && path === '/v1/accounts') {
        return json({ accountId: 'loomy-1', status: 'pending', authorizationUrl: null }, 201)
      }
      return json({ error: { kind: 'TERMINAL', message: `no such route ${method} ${path}` } }, 404)
    }) as typeof fetch

    const [provider] = buildRemoteProviders({ manifest: MANIFEST, endpoints: { baseUrl: 'http://ext.local', token: 't' }, fetch: fetchImpl })
    const started = await provider!.auth.beginLogin!({ provider: 'zcode', accountId: 'loomy-1' })

    expect(started.loginUrl).toBeUndefined()
    expect(started.needsManual).toBe(true)
  })

  it('still fails when the second phase answers a real error', async () => {
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'POST' && path === '/v1/accounts') {
        return json({ accountId: 'x', status: 'pending', authorizationUrl: null }, 201)
      }
      return json({ error: { kind: 'UPSTREAM_5XX', message: 'boom' } }, 502)
    }) as typeof fetch

    const [provider] = buildRemoteProviders({ manifest: MANIFEST, endpoints: { baseUrl: 'http://ext.local', token: 't' }, fetch: fetchImpl })
    await expect(provider!.auth.beginLogin!({ provider: 'zcode', accountId: 'x' })).rejects.toThrow(/boom/)
  })
})

// ---------------------------------------------------------------------------
// Account failover on a model-entitlement rejection
// ---------------------------------------------------------------------------

function mockProvider(id: string, chat: (account: Account, req: ChatRequest) => Promise<ChatResult>): Provider {
  return {
    id,
    displayName: id,
    capabilities: {
      supportsOAuth: false,
      supportsRefreshToken: false,
      supportsQuota: true,
      supportsCredits: false,
      supportsStreaming: true,
      supportsVision: false,
      supportsToolCall: true,
      supportsMultipleAccounts: true,
      needsCaptcha: false,
      loginMode: 'import',
      protocol: 'openai-chat',
    },
    auth: {},
    ops: {},
    chat: {
      async listModels(): Promise<ModelEntry[]> {
        return [{
          modelId: `${id}::m`, provider: id, upstreamModel: 'm', name: 'm',
          capabilities: { vision: false, toolCall: false, streaming: true },
          enabled: true, priority: 0, metadataJson: null,
        }]
      },
      chat(_ctx: ProviderCtx, req: ChatRequest, acc: Account): Promise<ChatResult> {
        return chat(acc, req)
      },
      async *stream(): AsyncIterable<ChatChunk> {
        yield { text: '', finishReason: 'stop' }
      },
    },
  }
}

function account(id: string, provider: string, metadata?: Record<string, unknown>): Account {
  return {
    id,
    provider,
    displayName: id,
    status: 'active',
    enabled: true,
    authenticated: true,
    tokenExpiryAt: null,
    refreshable: false,
    credentialKey: `CRED_${id.toUpperCase()}`,
    failureCount: 0,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastError: null,
    cooldownUntil: null,
    modelRateLimits: {},
    quotaJson: null,
    lastQuotaAt: null,
    lastCreditClaimAt: null,
    quotaManualRequired: false,
    providerMetadataJson: metadata ? JSON.stringify(metadata) : null,
    createdAt: 0,
    updatedAt: 0,
  }
}

function harness(accounts: Account[], chat: (account: Account, req: ChatRequest) => Promise<ChatResult>) {
  const store = new MemoryStore()
  const cipher = new CredentialCipher('0123456789abcdef')
  const registry = new ProviderRegistry()
  registry.register(mockProvider('zcode', chat))
  for (const a of accounts) {
    store.createAccount(a)
    store.setCredential(a.credentialKey, cipher.encryptJson({ token: 't' }))
  }
  store.upsertModels([{
    modelId: 'zcode::m', provider: 'zcode', upstreamModel: 'm', name: 'm',
    capabilities: { vision: false, toolCall: false, streaming: true },
    enabled: true, priority: 0, metadataJson: null,
  }])
  const ctx = {
    config: loadConfig({ GATEWAY_API_KEY: 'k', GATEWAY_SECRET: '0123456789abcdef', GATEWAY_ADMIN_TOKEN: 'a' } as NodeJS.ProcessEnv),
    store,
    cipher,
    registry,
    router: new ModelRouter(registry, () => store.listModels()),
    pool: new AccountPool({
      listAccounts: (p) => store.listAccounts(p).map((s) => s.account),
      getAccount: (id) => store.getAccount(id)?.account,
      patchAccount: (id, patch) => void store.patchAccount(id, patch),
      hasCredential: () => true,
    }),
    now: () => Date.now(),
  }
  return { store, chat: new ChatService(ctx) }
}

const REQ = { model: 'zcode::m', messages: [{ role: 'user' as const, content: 'hi' }], stream: false }

describe('model entitlement failures', () => {
  it('skips the account that lacks the model and serves from the next one', async () => {
    const attempted: string[] = []
    const { store, chat } = harness(
      [account('trial', 'zcode'), account('paid', 'zcode')],
      async (acc) => {
        attempted.push(acc.id)
        if (acc.id === 'trial') {
          throw new UpstreamError({ kind: 'MODEL_NOT_ALLOWED', message: 'model not allowed', provider: 'zcode' })
        }
        return { content: 'ok', finishReason: 'stop' }
      },
    )

    const outcome = await chat.handle(REQ)
    expect(outcome.kind).toBe('result')
    expect(attempted).toEqual(['trial', 'paid'])

    const meta = JSON.parse(store.getAccount('trial')!.account.providerMetadataJson!) as { deniedModels?: string[] }
    expect(meta.deniedModels).toContain('m')
  })

  it('honours a declared account model list written by the extension', async () => {
    const { chat } = harness(
      [account('trial', 'zcode', { models: ['flash'] }), account('paid', 'zcode', { models: ['m'] })],
      async (acc) => {
        if (acc.id !== 'paid') throw new Error(`picked ${acc.id}`)
        return { content: 'ok', finishReason: 'stop' }
      },
    )
    const outcome = await chat.handle(REQ)
    expect(outcome).toMatchObject({ kind: 'result', accountId: 'paid' })
  })
})

describe('account metadata sync', () => {
  it('passes the extension metadata learned at login into Core', async () => {
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/v1/accounts') {
        return json({ accountId: 'a1', status: 'pending', authorizationUrl: 'https://x', expiresIn: 60 }, 201)
      }
      if (path === '/v1/accounts/a1') {
        return json({
          account: {
            accountId: 'a1',
            providerId: 'zcode',
            displayName: 'a1',
            status: 'active',
            manualAction: null,
            quota: null,
            lastError: null,
            lastSuccessAt: null,
            lastFailureAt: null,
            metadata: { plan: 'start-plan', models: ['glm-5.3-flash'] },
          },
        })
      }
      return json({ error: { kind: 'TERMINAL', message: `no route ${path}` } }, 404)
    }) as typeof fetch

    const [provider] = buildRemoteProviders({ manifest: MANIFEST, endpoints: { baseUrl: 'http://ext.local', token: 't' }, fetch: fetchImpl })
    const polled = await provider!.auth.pollLogin!('a1', 'zcode')
    expect(polled.done).toBe(true)
    expect(polled.providerMetadata).toEqual({ plan: 'start-plan', models: ['glm-5.3-flash'] })

    const synced = await provider!.ops.syncAccountMetadata!({ provider: 'zcode', resolveCredential: async () => undefined }, account('a1', 'zcode'))
    expect(synced).toMatchObject({ plan: 'start-plan' })
  })

  it('omits metadata when the extension has none (older extensions)', async () => {
    const fetchImpl = (async () => json({
      account: {
        accountId: 'a1', providerId: 'zcode', displayName: 'a1', status: 'active',
        manualAction: null, quota: null, lastError: null, lastSuccessAt: null, lastFailureAt: null, metadata: {},
      },
    })) as typeof fetch
    const [provider] = buildRemoteProviders({ manifest: MANIFEST, endpoints: { baseUrl: 'http://ext.local', token: 't' }, fetch: fetchImpl })
    const synced = await provider!.ops.syncAccountMetadata!({ provider: 'zcode', resolveCredential: async () => undefined }, account('a1', 'zcode'))
    expect(synced).toBeUndefined()
  })
})

describe('action payload envelope', () => {
  it('forwards the plan_id Core sends inside the payload object', async () => {
    let received: string | undefined
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { payload?: { plan_id?: string } }
      received = body.payload?.plan_id
      return json({ ok: true })
    }) as typeof fetch

    await new RemoteExtensionClient({ endpoints: { baseUrl: 'http://ext.local', token: 't' }, fetch: fetchImpl })
      .invokeAction({ actionId: 'claim-plan', accountId: 'a1', payload: { plan_id: 'p-1' } })
    expect(received).toBe('p-1')
  })
})
