/**
 * ZCode 配额读取（billing + balance 双平面）。
 *
 * 移植自 Core 内置适配器的 fetchQuota，逻辑保持一致：billing 为主、
 * balance 兜底；字段探测顺序与内置版相同（remaining/available/left/balance
 * 与 total/quota/limit）。失败时返回 known:false 而不是抛——面板宁可显示
 * "未知"也不伪造数字（声明式额度契约的要求）。
 */
import { ZCODE_API_BASE, authHeaders, type ZCodeCredential } from './upstream-auth.js'

export type Fetcher = typeof fetch

export interface QuotaFetchResult {
  known: boolean
  remaining: number | null
  total: number | null
  resetAt: number | null
  /**
   * Where `remaining` came from. `upstream` = the billing payload reported a
   * counter; `local-estimate` = derived from tokens this extension metered
   * against the reported grant (other clients are invisible to us). Callers
   * must not label a local estimate as authoritative.
   */
  remainingSource: 'upstream' | 'local-estimate' | null
  /** Stable identity of the plan window the metered usage belongs to. */
  usageWindow: string | null
  lastUpdatedAt: number
  rawJson: string | null
  /**
   * Parsed billing payload. Callers also use it to classify the account's plan
   * mode (the `plans[]` entries are the only authoritative source).
   */
  billing: Record<string, unknown> | null
}

/**
 * @param usedTokens tokens this extension has metered for the account since the
 *   plan started. Upstream's billing payload reports only the grant
 *   (`grant_units`) and exposes no counter or usage endpoint, so remaining is
 *   derived locally from the `usage` block every chat response carries.
 *   `null` means "not metered yet" — remaining then stays null rather than
 *   pretending the whole grant is untouched.
 */
export async function fetchQuotaRaw(
  credential: ZCodeCredential,
  fetcher: Fetcher = fetch,
  apiBase: string = ZCODE_API_BASE,
  usedTokens: number | null = null,
): Promise<QuotaFetchResult> {
  const headers = { 'Content-Type': 'application/json', ...authHeaders(credential) }
  const now = Date.now()
  try {
    const [billingRes, balanceRes] = await Promise.all([
      fetcher(`${apiBase}/zcode-plan/billing/current`, { headers }),
      fetcher(`${apiBase}/zcode-plan/billing/balance`, { headers }).catch(() => null),
    ])
    if (!billingRes.ok) {
      return {
        known: false, remaining: null, total: null, resetAt: null, remainingSource: null, usageWindow: null,
        lastUpdatedAt: now, rawJson: null, billing: null,
      }
    }
    const billing = (await billingRes.json()) as Record<string, unknown>
    const balance = balanceRes?.ok ? ((await balanceRes.json()) as Record<string, unknown>) : null
    const data = (billing.data ?? billing) as Record<string, unknown>
    // Two response shapes are live:
    //   flat      { data: { remaining, total, reset_at } }        (older plans)
    //   plan-list { data: { plans: [{ ends_at,
    //                               entitlements: [{ grant_units }] }] } }
    // The plan-list shape carries no `used`/`remaining` counter at all, so the
    // grant is reported as the *total* and remaining stays null — never derive
    // remaining from the grant (that would claim untouched quota we cannot see).
    const planTotals = sumPlanGrants(data)
    const upstreamRemaining = firstNumber(data, ['remaining', 'available', 'left', 'balance'])
    const total = firstNumber(data, ['total', 'quota', 'limit']) ?? planTotals.total
    const resetAt = firstNumber(data, ['resetAt', 'reset_at', 'expireAt', 'expires_at']) ?? planTotals.resetAt
    // Prefer the upstream counter when it exists; otherwise derive from the
    // locally metered usage against the grant. Never below zero, and never
    // guessed when nothing has been metered yet.
    const remainingSource: QuotaFetchResult['remainingSource'] = upstreamRemaining !== null
      ? 'upstream'
      : total !== null && usedTokens !== null
        ? 'local-estimate'
        : null
    const remaining = remainingSource === 'upstream'
      ? upstreamRemaining
      : remainingSource === 'local-estimate'
        ? Math.max(0, (total as number) - (usedTokens as number))
        : null
    return {
      known: remaining !== null || total !== null,
      remaining,
      total,
      resetAt,
      remainingSource,
      usageWindow: planTotals.window,
      lastUpdatedAt: now,
      rawJson: JSON.stringify({ billing, balance }),
      billing,
    }
  } catch {
    return {
      known: false, remaining: null, total: null, resetAt: null, remainingSource: null, usageWindow: null,
      lastUpdatedAt: now, rawJson: null, billing: null,
    }
  }
}

/**
 * Sum `data.plans[].entitlements[].grant_units` for the active plans and take
 * the latest `ends_at`. Returns nulls when the payload has no plan list.
 */
function sumPlanGrants(
  data: Record<string, unknown>,
): { total: number | null; resetAt: number | null; window: string | null } {
  const plans = data.plans
  if (!Array.isArray(plans) || plans.length === 0) return { total: null, resetAt: null, window: null }
  let total = 0
  let sawGrant = false
  /** latest ends_at in MILLISECONDS — kept in ms so comparisons never mix units */
  let resetAtMs: number | null = null
  const windowIds: string[] = []
  for (const plan of plans as Array<Record<string, unknown>>) {
    if (typeof plan.status === 'string' && plan.status.toLowerCase() !== 'active') continue
    const entitlements = plan.entitlements
    if (Array.isArray(entitlements)) {
      for (const ent of entitlements as Array<Record<string, unknown>>) {
        const grant = firstNumber(ent, ['grant_units', 'grantUnits'])
        if (grant !== null) {
          total += grant
          sawGrant = true
        }
      }
    }
    // ends_at is unix SECONDS upstream; convert once, compare in ms.
    const endsAtSec = firstNumber(plan, ['ends_at', 'endsAt'])
    const endsAtMs = endsAtSec === null ? null : endsAtSec * 1000
    if (endsAtMs !== null && (resetAtMs === null || endsAtMs > resetAtMs)) resetAtMs = endsAtMs
    const planId = plan.plan_id ?? plan.planId
    if (typeof planId === 'string' && planId.trim().length > 0) windowIds.push(planId.trim())
  }
  return {
    total: sawGrant ? total : null,
    resetAt: resetAtMs,
    // A window is identified by the active plan ids + the latest end instant.
    // A campaign with no plan ids still gets a time-bounded identity.
    window: windowIds.length > 0 || resetAtMs !== null
      ? `${windowIds.sort().join('+')}@${resetAtMs ?? 0}`
      : null,
  }
}

function firstNumber(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim())
  }
  return null
}
