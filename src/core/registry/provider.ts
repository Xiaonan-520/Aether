/**
 * Provider interface (the seam between Gateway Core and provider adapters).
 *
 * Gateway Core knows ONLY: authenticate/refresh/models/chat/stream/quota/claim/health
 * plus capabilities. Every piece of provider-specific behavior (HMAC, DPoP,
 * external-link-v2, WASM encryption, Anthropic protocol, token exchange, captcha)
 * must live inside an adapter implementing this interface — never in Core.
 */

import type {
  Account,
  ChatChunk,
  ChatRequest,
  ChatResult,
  ModelEntry,
  ProviderCapabilities,
  QuotaSnapshot,
  ClaimOutcome,
  Tool,
} from '../types.js'
import type { UpstreamError } from '../errors/upstream-error.js'

/** Result of a credential resolution for one account. */
export interface CredentialHandle {
  /** opaque blob identifying the resolved secret; adapter interprets it */
  ref: string
  /** when the access token expires (ms) — may be null if unknown */
  expiresAt: number | null
  /** whether this handle can be refreshed */
  refreshable: boolean
  /** the decrypted credential JSON (provider-specific shape); undefined if absent */
  credential?: unknown
}

export interface BeginLoginInput {
  provider: string
  accountId: string
  /**
   * Phone number for providers whose login mode is `sms`. Optional and ignored
   * by every other login mode, so it introduces no provider branch in Core.
   */
  phone?: string
}
export interface BeginLoginResult {
  loginUrl?: string
  deviceCode?: string
  verificationUriComplete?: string
  expiresIn?: number
  pollInterval?: number
  /** true when this provider needs human interaction (sms/captcha) to finish login */
  needsManual?: boolean
}
export interface PollLoginResult {
  done: boolean
  success?: boolean
  loginUrl?: string
  error?: string
  /**
   * Opaque, non-secret account metadata the provider learned during login
   * (e.g. plan + model entitlement). Persisted into the account's
   * providerMetadataJson so account selection can use it.
   */
  providerMetadata?: Record<string, unknown>
  /** when success: the credential payload to persist for the account */
  credential?: unknown
  /** when success: access-token expiry (ms) */
  expiresAt?: number | null
  /** when success: a display name discovered during login */
  displayName?: string
}

export interface RefreshResult {
  refreshable: boolean
  expiresAt: number | null
  /** true if refresh was performed and credential updated */
  refreshed: boolean
  error?: string
  /**
   * When set, the provider produced a new credential (e.g. a rotated refresh
   * token) that the caller MUST persist for the account. Providers that only
   * slide an expiry may omit it.
   */
  credential?: unknown
}

export interface ProviderChatImpl {
  /** must be safe to call repeatedly (cached by callers) */
  listModels(ctx: ProviderCtx, account: Account): Promise<ModelEntry[]>
  /** non-streaming convenience; adapters may implement via stream() */
  chat(
    ctx: ProviderCtx,
    req: ChatRequest,
    account: Account,
    tools?: Tool[],
  ): Promise<ChatResult>
  /** streaming; yields canonical ChatChunk */
  stream(
    ctx: ProviderCtx,
    req: ChatRequest,
    account: Account,
    tools?: Tool[],
  ): AsyncIterable<ChatChunk>
}

export interface ProviderAuthImpl {
  beginLogin?(input: BeginLoginInput): Promise<BeginLoginResult>
  pollLogin?(accountId: string, provider: string): Promise<PollLoginResult>
  /** upload a credential blob for an account (disk-credential / import modes) */
  /**
   * Import / exchange a credential for an account.
   *
   * The payload is provider-specific (an auth code, a refresh token, an AK/SK
   * blob, or a ready credential). When the adapter produced a credential from
   * that payload it MUST return it as `credential` so the caller can persist
   * it; a provider that merely validates a ready blob may omit it.
   */
  importCredential?(accountId: string, provider: string, payload: unknown): Promise<ImportCredentialResult>
}

export interface ImportCredentialResult {
  expiresAt: number | null
  refreshable: boolean
  /** when set, the credential the caller must persist for the account */
  credential?: unknown
  /** when set, a display name discovered during the exchange */
  displayName?: string
}

export interface ProviderOpsImpl {
  /** always try to refresh; throw UpstreamError('TERMINAL') if truly dead */
  refreshAccount?(
    ctx: ProviderCtx,
    account: Account,
  ): Promise<RefreshResult>
  getQuota?(ctx: ProviderCtx, account: Account): Promise<QuotaSnapshot>
  claimCredits?(ctx: ProviderCtx, account: Account): Promise<ClaimOutcome>
  /** lightweight health probe (auth validity / reachability) */
  healthCheck?(ctx: ProviderCtx, account: Account): Promise<{ ok: boolean; error?: string }>
  /**
   * Re-read the provider-owned account metadata (plan, model entitlement, …).
   *
   * Remote extensions own their account rows, so Core can only learn a plan
   * change by asking. Returning undefined means "nothing to sync".
   */
  syncAccountMetadata?(ctx: ProviderCtx, account: Account): Promise<Record<string, unknown> | undefined>
  /**
   * Push an enable/disable decision to the provider's own account store.
   *
   * In-process adapters keep the flag in Core's DB and omit this; remote
   * extensions own their account state (RFC §10.3), so Core's local
   * `enabled=false` alone would leave the extension still routing to it.
   */
  setAccountEnabled?(ctx: ProviderCtx, account: Account, enabled: boolean): Promise<void>
  /**
   * Read the provider's own plan-claim status (remote extensions only).
   *
   * Some extensions claim trial campaigns on their own timer, so Core has no
   * record of those attempts. Surfacing them lets the Console show what is
   * actually happening instead of an empty claim history.
   */
  getClaimStatus?(ctx: ProviderCtx, account: Account): Promise<unknown>
  /** true when the upstream error is terminal for this account */
  mapError?(err: unknown): UpstreamError
}

export interface ProviderCtx {
  provider: string
  /** resolves the secret for an account (adapter interprets CredentialHandle.ref) */
  resolveCredential(account: Account): Promise<CredentialHandle | undefined>
}

/** One installed provider adapter. */
export interface Provider {
  id: string
  displayName: string
  capabilities: ProviderCapabilities
  auth: ProviderAuthImpl
  ops: ProviderOpsImpl
  chat: ProviderChatImpl
}
