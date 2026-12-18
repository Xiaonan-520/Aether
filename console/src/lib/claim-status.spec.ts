/**
 * normalizeProviderClaimStatus turns Core's opaque per-account claim status
 * into rows the Auto claim tab can render.
 */
import { describe, expect, it } from 'vitest'
import { normalizeProviderClaimStatus } from './api'

describe('normalizeProviderClaimStatus', () => {
  it('returns nothing when the core does not report provider status', () => {
    expect(normalizeProviderClaimStatus(undefined)).toEqual([])
  })

  it('projects the extension account state for one account', () => {
    const rows = normalizeProviderClaimStatus([
      {
        accountId: 'zcode-a',
        status: {
          enabled: true,
          accounts: [{
            accountId: 'zcode-a',
            running: true,
            holdUntil: 1_900_000_000_000,
            lastTickAt: 1_800_000_000_000,
            lastOutcome: { ok: true, planId: 'plan-1', endsAt: 1_900_000_000 },
          }],
        },
      },
    ])
    expect(rows).toEqual([{
      accountId: 'zcode-a',
      running: true,
      holdUntil: 1_900_000_000_000,
      lastTickAt: 1_800_000_000_000,
      lastOutcome: { ok: true, planId: 'plan-1', endsAt: 1_900_000_000 },
    }])
  })

  it('surfaces a per-account failure instead of dropping the row', () => {
    const rows = normalizeProviderClaimStatus([{ accountId: 'zcode-a', error: 'extension unreachable' }])
    expect(rows).toEqual([{ accountId: 'zcode-a', error: 'extension unreachable' }])
  })

  it('keeps a stopped scheduler visible with its reason', () => {
    const rows = normalizeProviderClaimStatus([
      {
        accountId: 'zcode-b',
        status: { accounts: [{ accountId: 'zcode-b', running: false, stoppedReason: 'login_required' }] },
      },
    ])
    expect(rows[0]).toMatchObject({ accountId: 'zcode-b', running: false, stoppedReason: 'login_required' })
  })

  it('tolerates a status object without this account (older extension)', () => {
    const rows = normalizeProviderClaimStatus([{ accountId: 'zcode-c', status: { enabled: true, accounts: [] } }])
    expect(rows).toEqual([{ accountId: 'zcode-c' }])
  })

  it('ignores entries without an account id and non-object payloads', () => {
    expect(normalizeProviderClaimStatus([
      { status: { accounts: [] } },
      null as never,
      'nope' as never,
    ])).toEqual([])
  })
})
