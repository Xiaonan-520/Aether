/**
 * Home page: gateway overview + provider list. All data comes from
 * GET /api/console/overview — the provider list is whatever the core has
 * registered, so new providers appear without any UI change.
 *
 * Layout is a metric strip over a dense table rather than a grid of cards: the
 * four figures are one line of information, and providers are records to scan
 * and compare, which a table does better than a card wall.
 */
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { api, ApiError, type ConsoleProvider } from '@/lib/api'
import { useQuery } from '@/lib/use-query'
import { formatTime, rollUpAccounts, formatReset } from '@/lib/status'
import { summarizeQuotas, type QuotaSummary } from '@/lib/quota-display'
import { copy } from '@/lib/copy'
import { StatusBadge, StatusDot } from '@/components/console/status'
import { PageHeader } from '@/components/console/page-header'
import { MetricStrip, type Metric } from '@/components/console/metric-strip'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Skeleton } from '@/components/ui/skeleton'
import {
  ArrowRightIcon,
  RefreshCwIcon,
  ServerIcon,
  TriangleAlertIcon,
} from 'lucide-react'

const STALE_AFTER_MS = 90_000
const AUTO_REFRESH_MS = 60_000

export function HomePage() {
  const [now, setNow] = useState(() => Date.now())

  const query = useQuery(() => api.overview(), [])
  const [refreshing, setRefreshing] = useState(false)

  // quiet auto-refresh: background revalidation, no page-level animation
  useEffect(() => {
    const id = setInterval(() => {
      query.refetch()
    }, AUTO_REFRESH_MS)
    return () => clearInterval(id)
  }, [query])

  // re-render relative timestamps every 30s
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(id)
  }, [])

  const manualRefresh = async () => {
    setRefreshing(true)
    try {
      await api.overview()
      query.refetch()
      toast.success(copy.home.refreshed)
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : copy.home.refreshFailed)
    } finally {
      setRefreshing(false)
    }
  }

  const overview = query.data
  const stale =
    query.fetchedAt !== null && now - query.fetchedAt > STALE_AFTER_MS && !query.loading

  return (
    <TooltipProvider>
      <div className="flex flex-col">
        <PageHeader
          title={copy.home.title}
          description={copy.home.description}
          actions={
            <Button
              variant="outline"
              size="sm"
              onClick={manualRefresh}
              disabled={refreshing || query.loading}
            >
              <RefreshCwIcon className={refreshing ? 'animate-spin' : undefined} />
              {copy.common.refresh}
            </Button>
          }
        />

        {query.error ? (
          <Alert variant="destructive" className="mb-5">
            <TriangleAlertIcon />
            <AlertTitle>{copy.home.loadError}</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center gap-3">
              <span>{query.error.message}</span>
              <Button variant="outline" size="sm" onClick={query.refetch}>
                {copy.common.retry}
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        {query.loading && !overview ? <OverviewSkeleton /> : null}

        {overview ? (
          <>
            <OverviewStats
              totals={overview.totals}
              generatedAt={overview.generatedAt}
              stale={stale}
              now={now}
            />
            {overview.providers.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <ServerIcon />
                  </EmptyMedia>
                  <EmptyTitle>{copy.home.emptyTitle}</EmptyTitle>
                  <EmptyDescription>{copy.home.emptyDescription}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <ProviderTable providers={overview.providers} />
            )}
          </>
        ) : null}
      </div>
    </TooltipProvider>
  )
}

function OverviewStats({
  totals,
  generatedAt,
  stale,
  now,
}: {
  totals: {
    providers: number
    accounts: number
    accountsAvailable: number
    models: number
    claimsToday: { success: number; failed: number }
  }
  generatedAt: number
  stale: boolean
  now: number
}) {
  const claimLabel =
    totals.claimsToday.success + totals.claimsToday.failed === 0
      ? copy.home.metrics.noAttempts
      : copy.home.metrics.attempts(totals.claimsToday.success, totals.claimsToday.failed)

  const metrics: Metric[] = [
    { label: copy.home.metrics.providers, value: totals.providers },
    {
      label: copy.home.metrics.accountsAvailable,
      value: `${totals.accountsAvailable} / ${totals.accounts}`,
      hint: copy.home.metrics.accountsHint,
    },
    { label: copy.home.metrics.models, value: totals.models },
    {
      label: copy.home.metrics.autoClaim,
      value: claimLabel,
      hint: copy.home.metrics.claimHint,
      tone: totals.claimsToday.failed > 0 ? 'warn' : 'default',
    },
  ]

  return (
    <div className="flex flex-col">
      <MetricStrip metrics={metrics} />
      <p className="pt-3 pb-5 text-2xs text-muted-foreground">
        {copy.home.snapshot(formatTime(generatedAt, now))} ·{' '}
        {stale ? copy.home.staleHint : copy.home.refreshHint}
      </p>
    </div>
  )
}

function ProviderTable({ providers }: { providers: ConsoleProvider[] }) {
  return (
    <div className="-mx-3">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{copy.home.table.provider}</TableHead>
            <TableHead className="text-right">{copy.home.table.accounts}</TableHead>
            <TableHead className="text-right">{copy.home.table.models}</TableHead>
            <TableHead className="hidden md:table-cell">{copy.home.table.quota}</TableHead>
            <TableHead className="hidden lg:table-cell">{copy.home.table.claim}</TableHead>
            <TableHead>{copy.common.status}</TableHead>
            <TableHead className="w-px" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {providers.map((provider) => (
            <ProviderRow key={provider.id} provider={provider} />
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

function ProviderRow({ provider }: { provider: ConsoleProvider }) {
  const roll = rollUpAccounts(provider.accounts)
  const quotaSummary = summarizeQuotas(provider.quotas)
  const claim = provider.claim
  const claimSupported = provider.capabilities.supportsCredits === true
  const attention = provider.accounts.needsAttention

  return (
    // The whole row navigates: the provider name is the link, and a stretched
    // overlay makes the rest of the row clickable without nesting interactives.
    <TableRow className="group relative">
      <TableCell className="max-w-64">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-sm bg-secondary text-xs font-medium uppercase text-secondary-foreground">
            {provider.id.slice(0, 2)}
          </span>
          <span className="flex min-w-0 flex-col">
            <a
              href={`#/providers/${encodeURIComponent(provider.id)}`}
              className="truncate font-medium text-foreground after:absolute after:inset-0 hover:text-primary"
            >
              {provider.displayName}
            </a>
            <span className="truncate font-mono text-2xs text-muted-foreground">{provider.id}</span>
          </span>
        </div>
      </TableCell>

      <TableCell className="nums text-right">
        <span className={attention > 0 ? 'text-warning' : undefined}>
          {provider.accounts.available} / {provider.accounts.total}
        </span>
        {attention > 0 ? (
          <span className="ml-1.5 text-2xs text-warning">({attention})</span>
        ) : null}
      </TableCell>

      <TableCell className="nums text-right text-muted-foreground">{provider.models.total}</TableCell>

      <TableCell className="hidden max-w-56 md:table-cell">
        <QuotaCell summary={quotaSummary} supportsQuota={provider.capabilities.supportsQuota} />
      </TableCell>

      <TableCell className="hidden lg:table-cell">
        {!claimSupported ? (
          <span className="text-xs text-muted-foreground">{copy.home.claim.notSupported}</span>
        ) : !claim.hasHistory ? (
          <span className="text-xs text-muted-foreground">{copy.home.claim.noHistory}</span>
        ) : (
          <span className="flex items-center gap-1.5 text-xs">
            <StatusDot
              severity={
                claim.lastOutcome?.kind === 'success' || claim.lastOutcome?.kind === 'already_claimed'
                  ? 'ok'
                  : 'warn'
              }
            />
            <span className="truncate">{claim.lastOutcome?.kind ?? copy.common.unknown}</span>
            <span className="text-muted-foreground">{formatTime(claim.lastAttemptAt)}</span>
          </span>
        )}
      </TableCell>

      <TableCell>
        <StatusBadge label={roll.label} severity={roll.severity} size="sm" />
      </TableCell>

      <TableCell className="w-px pr-0">
        <ArrowRightIcon className="size-3.5 text-muted-foreground transition-colors group-hover:text-primary" />
      </TableCell>
    </TableRow>
  )
}

/**
 * Compact provider-row quota summary. A single account keeps a one-line shape.
 * Multiple accounts are summed only when their resource and unit are
 * comparable; unknown accounts are counted, never coerced to zero.
 */
function QuotaCell({
  summary,
  supportsQuota,
}: {
  summary: QuotaSummary
  supportsQuota: boolean
}) {
  if (summary.kind === 'none') {
    return (
      <span className="text-xs text-muted-foreground">
        {supportsQuota ? copy.home.quota.none : copy.home.quota.notSupported}
      </span>
    )
  }

  if (summary.kind === 'single') {
    return (
      <span className="flex flex-wrap items-baseline gap-x-2">
        <span className={`nums text-sm ${summary.unknown ? 'text-muted-foreground' : 'font-medium'}`}>
          {summary.value}
        </span>
        {summary.unknown ? null : (
          <span className="text-2xs text-muted-foreground">
            {formatReset(summary.resetAt)} · {formatTime(summary.lastUpdatedAt)}
          </span>
        )}
      </span>
    )
  }

  if (summary.kind === 'aggregate') {
    return (
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="nums text-sm font-medium">{summary.value}</span>
          {summary.unit ? <span className="text-2xs text-muted-foreground">{summary.unit}</span> : null}
          <span className="text-2xs text-muted-foreground">
            {copy.home.quota.accountCount(summary.accountCount)}
          </span>
        </span>
        {summary.unknownCount > 0 ? (
          <span className="text-2xs text-warning">
            {copy.home.quota.unknownExcluded(summary.unknownCount)}
          </span>
        ) : null}
      </span>
    )
  }

  if (summary.kind === 'unavailable') {
    return (
      <span className="text-xs text-muted-foreground">
        {copy.home.quota.unknownAccounts(summary.accountCount)}
      </span>
    )
  }

  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="text-2xs text-muted-foreground">
        {copy.home.quota.perAccount(summary.accountCount)}
      </span>
      {summary.items.map((item) => (
        <span key={item.accountId} className="flex min-w-0 items-baseline justify-between gap-3">
          <span className="truncate text-2xs text-muted-foreground">{item.label}</span>
          <span className={`nums shrink-0 text-xs ${item.unknown ? 'text-muted-foreground' : ''}`}>
            {item.value}
            {item.unit ? ` ${item.unit}` : ''}
          </span>
        </span>
      ))}
    </span>
  )
}

function OverviewSkeleton() {
  return (
    <div className="flex flex-col">
      <div className="grid grid-cols-2 gap-x-6 gap-y-5 border-y border-border-subtle py-5 sm:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="flex flex-col gap-1.5">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-6 w-12" />
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-3 pt-6">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3">
            <Skeleton className="size-7 rounded-sm" />
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="ml-auto h-3.5 w-12" />
            <Skeleton className="h-3.5 w-16" />
          </div>
        ))}
      </div>
    </div>
  )
}
