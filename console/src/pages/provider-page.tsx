/**
 * Provider detail page. Overview column on the left (identity, capability
 * badges, account roll-up, claim state), the working tables on the right with
 * Accounts as the default. Sections render real core data and mark unsupported
 * features explicitly instead of showing dead controls.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  api,
  ApiError,
  normalizeProviderClaimStatus,
  type Account,
  type BeginLoginResult,
  type ConsoleProvider,
  type ProviderClaimAccountState,
  type QuotaResource,
} from '@/lib/api'
import { useQuery, type QueryState } from '@/lib/use-query'
import { accountStatus, formatQuota, formatReset, formatTime } from '@/lib/status'
import { quotaSource, quotaUnit, readAccountQuota } from '@/lib/quota-display'
import { triggerQuotaSyncAndWait, type QuotaSyncState } from '@/lib/quota-sync'
import { copy } from '@/lib/copy'
import { StatusBadge, DataPoint } from '@/components/console/status'
import { PageHeader } from '@/components/console/page-header'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Spinner } from '@/components/ui/spinner'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  ArrowLeftIcon,
  CopyIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from 'lucide-react'

export function ProviderPage({ id, onBack }: { id: string; onBack: () => void }) {
  const overview = useQuery(() => api.overview(), [])
  const provider = overview.data?.providers.find((p) => p.id === id)

  if (overview.loading && !overview.data) {
    return <DetailSkeleton />
  }
  if (overview.error) {
    return (
      <LoadError
        message={overview.error.message}
        onRetry={overview.refetch}
        onBack={onBack}
      />
    )
  }
  if (!provider) {
    return (
      <LoadError
        message={copy.provider.notRegistered(id)}
        onRetry={overview.refetch}
        onBack={onBack}
      />
    )
  }
  return <ProviderDetail provider={provider} onBack={onBack} onRefreshProvider={overview.refetch} />
}

function LoadError({
  message,
  onRetry,
  onBack,
}: {
  message: string
  onRetry: () => void
  onBack: () => void
}) {
  return (
    <div className="flex flex-col gap-6">
      <BackLink onBack={onBack} />
      <Alert variant="destructive">
        <TriangleAlertIcon />
        <AlertTitle>{copy.provider.loadError}</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center gap-3">
          <span>{message}</span>
          <Button variant="outline" size="sm" onClick={onRetry}>
            {copy.common.retry}
          </Button>
        </AlertDescription>
      </Alert>
    </div>
  )
}

function BackLink({ onBack }: { onBack: () => void }) {
  return (
    <button
      type="button"
      onClick={onBack}
      className="inline-flex w-fit items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
    >
      <ArrowLeftIcon className="size-3.5" />
      {copy.common.back}
    </button>
  )
}

function DetailSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="h-4 w-16" />
      <div className="flex items-center gap-3">
        <Skeleton className="size-10 rounded-md" />
        <div className="flex flex-col gap-1.5">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-3 w-64" />
        </div>
      </div>
      <div className="flex gap-2">
        <Skeleton className="h-8 w-20" />
        <Skeleton className="h-8 w-20" />
        <Skeleton className="h-8 w-20" />
      </div>
      <div className="flex flex-col gap-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-11 w-full" />
        ))}
      </div>
    </div>
  )
}

function ProviderDetail({
  provider,
  onBack,
  onRefreshProvider,
}: {
  provider: ConsoleProvider
  onBack: () => void
  onRefreshProvider: () => void
}) {
  const caps = provider.capabilities
  const [refreshKey, setRefreshKey] = useState(0)
  const accountsQuery = useQuery(() => api.accounts(provider.id), [provider.id, refreshKey])
  const refreshAll = () => {
    onRefreshProvider()
    setRefreshKey((key) => key + 1)
  }

  const roll = rollUp(provider.accounts)

  return (
    <TooltipProvider>
      <div className="flex flex-col gap-2">
        <BackLink onBack={onBack} />

        <PageHeader
          title={provider.displayName}
          description={`${provider.id} · ${caps.protocol}`}
          actions={
            <Button variant="outline" size="sm" onClick={refreshAll} disabled={accountsQuery.loading}>
              <RefreshCwIcon className={accountsQuery.loading ? 'animate-spin' : undefined} />
              {copy.common.refresh}
            </Button>
          }
        />

        <div className="flex flex-col gap-6 lg:flex-row lg:gap-8">
          {/* Overview column: identity and state at a glance. */}
          <aside className="flex shrink-0 flex-col gap-5 lg:w-60">
            <div className="flex flex-col gap-2.5">
              <span className="text-2xs text-muted-foreground">{copy.common.status}</span>
              <StatusBadge label={roll.label} severity={roll.severity} />
              <span className="nums text-sm text-muted-foreground">
                {provider.accounts.available} / {provider.accounts.total}{' '}
                {provider.accounts.needsAttention > 0
                  ? `· ${provider.accounts.needsAttention} ${copy.home.table.attention}`
                  : ''}
              </span>
            </div>

            <div className="rule" />

            <div className="flex flex-col gap-2">
              <span className="text-2xs text-muted-foreground">{copy.provider.tabs.credits}</span>
              <div className="flex flex-wrap gap-1.5">
                {caps.supportsQuota ? null : (
                  <Badge variant="outline">{copy.provider.quotaNA}</Badge>
                )}
                {caps.supportsCredits ? null : (
                  <Badge variant="outline">{copy.provider.claimNA}</Badge>
                )}
                {caps.needsCaptcha ? (
                  <Badge variant="outline" className="text-warning">
                    {copy.provider.captchaHandoff}
                  </Badge>
                ) : null}
                {caps.supportsQuota && caps.supportsCredits && !caps.needsCaptcha ? (
                  <span className="text-sm text-muted-foreground">{copy.common.none}</span>
                ) : null}
              </div>
            </div>

            <div className="rule" />

            <div className="flex flex-col gap-1.5">
              <span className="text-2xs text-muted-foreground">
                {copy.provider.claimSection.lastAttempt}
              </span>
              {!caps.supportsCredits ? (
                <span className="text-sm text-muted-foreground">{copy.provider.claimNA}</span>
              ) : !provider.claim.hasHistory ? (
                <span className="text-sm text-muted-foreground">
                  {copy.provider.claimSection.noHistory}
                </span>
              ) : (
                <span className="text-sm">
                  {provider.claim.lastOutcome?.kind ?? copy.common.unknown}
                  {provider.claim.lastOutcome?.credit !== undefined ? (
                    <span className="ml-1.5 text-success">+{provider.claim.lastOutcome.credit}</span>
                  ) : null}
                  <span className="ml-2 text-xs text-muted-foreground">
                    {formatTime(provider.claim.lastAttemptAt)}
                  </span>
                </span>
              )}
            </div>
          </aside>

          {/* Working area: Accounts first; the rest are secondary views. */}
          <div className="min-w-0 flex-1">
            <Tabs defaultValue="accounts">
              <TabsList className="mb-4">
                <TabsTrigger value="accounts">
                  {copy.provider.tabs.accounts}
                  {provider.accounts.needsAttention > 0 ? (
                    <Badge variant="outline" className="ml-1.5 text-warning">
                      {provider.accounts.needsAttention}
                    </Badge>
                  ) : null}
                </TabsTrigger>
                <TabsTrigger value="models">{copy.provider.tabs.models}</TabsTrigger>
                <TabsTrigger value="credits">{copy.provider.tabs.credits}</TabsTrigger>
                <TabsTrigger value="claim">{copy.provider.tabs.claim}</TabsTrigger>
              </TabsList>

              <TabsContent value="accounts">
                <AccountsSection provider={provider} query={accountsQuery} onChanged={refreshAll} />
              </TabsContent>
              <TabsContent value="models">
                <ModelsSection providerId={provider.id} />
              </TabsContent>
              <TabsContent value="credits">
                <QuotaSection
                  provider={provider}
                  accounts={accountsQuery.data?.accounts ?? []}
                  accountsLoading={accountsQuery.loading}
                  accountsError={accountsQuery.error}
                  refreshKey={refreshKey}
                  onRefresh={refreshAll}
                />
              </TabsContent>
              <TabsContent value="claim">
                <ClaimSection provider={provider} />
              </TabsContent>
            </Tabs>
          </div>
        </div>
      </div>
    </TooltipProvider>
  )
}

function rollUp(accounts: {
  total: number
  available: number
  needsAttention: number
}) {
  if (accounts.total === 0) return { label: copy.status.noAccounts, severity: 'neutral' as const }
  if (accounts.available > 0) {
    return accounts.needsAttention > 0
      ? { label: copy.status.degraded, severity: 'warn' as const }
      : { label: copy.status.healthy, severity: 'ok' as const }
  }
  if (accounts.needsAttention > 0)
    return { label: copy.status.needsAttention, severity: 'error' as const }
  return { label: copy.status.notReady, severity: 'warn' as const }
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

function AccountsSection({
  provider,
  query,
  onChanged,
}: {
  provider: ConsoleProvider
  query: QueryState<{ accounts: Account[] }>
  onChanged: () => void
}) {
  const accounts = query.data?.accounts ?? []

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">
          {copy.home.metrics.accountsHint}
        </p>
        <div className="flex items-center gap-2">
          <StartLogin providerId={provider.id} onSuccess={onChanged} />
        </div>
      </div>
      {query.error ? <SectionError message={query.error.message} onRetry={onChanged} /> : null}
      {query.loading && accounts.length === 0 ? (
        <div className="flex flex-col gap-2">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-11 w-full" />
          ))}
        </div>
      ) : null}
      {!query.loading && accounts.length === 0 && !query.error ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon"><KeyRoundIcon /></EmptyMedia>
            <EmptyTitle>{copy.provider.accounts.emptyTitle}</EmptyTitle>
            <EmptyDescription>
              {copy.provider.accounts.emptyDescription}{' '}
              {copy.provider.loginMode(provider.capabilities.loginMode)}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
      {accounts.length > 0 ? (
        <div className="-mx-3">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{copy.provider.accountTable.account}</TableHead>
                <TableHead>{copy.provider.accountTable.status}</TableHead>
                <TableHead className="hidden md:table-cell">{copy.provider.accountTable.quota}</TableHead>
                <TableHead className="hidden lg:table-cell">{copy.provider.accountTable.lastSuccess}</TableHead>
                <TableHead className="hidden lg:table-cell">{copy.provider.accountTable.tokenExpiry}</TableHead>
                <TableHead className="w-px">{copy.provider.accountTable.actions}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {accounts.map((a) => (
                <AccountRow key={a.id} account={a} onChanged={onChanged} />
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
    </div>
  )
}

function AccountRow({ account, onChanged }: { account: Account; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [quotaError, setQuotaError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const status = accountStatus(account.status)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const quota = useMemo(() => readAccountQuota(account.quotaJson), [account.quotaJson])

  const run = async (label: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(label)
    try {
      await fn()
      toast.success(ok)
      onChanged()
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : `${label} ${copy.errors.generic}`)
    } finally {
      setBusy(null)
    }
  }

  const syncQuota = async () => {
    setBusy('quota')
    setQuotaError(null)
    try {
      const result = await triggerQuotaSyncAndWait(account.id, {
        shouldStop: () => !mountedRef.current,
      })
      if (!mountedRef.current || result.stopped) return
      if (!result.ok) {
        const message = result.error ?? copy.provider.quotaSection.syncFailed
        setQuotaError(message)
        toast.error(message)
        return
      }
      toast.success(copy.provider.quotaSection.synced)
      onChanged()
    } catch (err) {
      if (!mountedRef.current) return
      const message =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : copy.provider.quotaSection.syncFailed
      setQuotaError(message)
      toast.error(message)
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  return (
    <TableRow>
      <TableCell className="max-w-48">
        <div className="flex min-w-0 flex-col">
          <span className="truncate font-medium">{account.displayName}</span>
          <span className="truncate font-mono text-2xs text-muted-foreground">{account.id}</span>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex flex-col items-start gap-1">
          <StatusBadge label={status.label} severity={status.severity} size="sm" />
          {account.lastError ? (
            <span className="max-w-48 truncate text-2xs text-destructive" title={account.lastError}>
              {account.lastError}
            </span>
          ) : null}
        </div>
      </TableCell>
      <TableCell className="hidden md:table-cell">
        <div className="flex min-w-0 flex-col gap-0.5">
          {quota && quota.known && (quota.remaining !== null || quota.total !== null) ? (
            <span className="nums text-sm">
              {formatQuota(quota.remaining ?? null, quota.total ?? null).value}
              {quota.unit ? <span className="ml-1 text-2xs font-normal text-muted-foreground">{quota.unit}</span> : null}
            </span>
          ) : account.lastQuotaAt ? (
            <span className="text-2xs text-muted-foreground">{copy.home.quota.none}</span>
          ) : (
            <span className="text-2xs text-muted-foreground">—</span>
          )}
          {quotaError ? (
            <span className="max-w-40 truncate text-2xs text-destructive" role="alert" title={quotaError}>
              {quotaError}
            </span>
          ) : null}
        </div>
      </TableCell>
      <TableCell className="nums hidden text-sm text-muted-foreground lg:table-cell">{formatTime(account.lastSuccessAt)}</TableCell>
      <TableCell className="hidden text-sm text-muted-foreground lg:table-cell">
        {account.tokenExpiryAt ? formatReset(account.tokenExpiryAt) : '—'}
      </TableCell>
      <TableCell>
        <div className="flex items-center justify-end gap-0.5">
          <Button
            variant="ghost"
            size="icon-sm"
            title={copy.provider.accounts.relogin}
            aria-label={copy.provider.accounts.relogin}
            disabled={busy !== null || !account.enabled}
            onClick={() => run('refresh', () => api.triggerJob(account.id, 'refresh'), copy.provider.accounts.relogin)}
          >
            {busy === 'refresh' ? <Spinner /> : <RefreshCwIcon />}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            title={copy.provider.quotaSection.syncNow}
            aria-label={copy.provider.quotaSection.syncNow}
            disabled={busy !== null || !account.enabled}
            onClick={syncQuota}
          >
            {busy === 'quota' ? <Spinner /> : <span className="text-xs font-semibold">Q</span>}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy !== null}
            onClick={() =>
              run(
                'toggle',
                () => api.patchAccount(account.id, { enabled: !account.enabled }),
                account.enabled ? copy.provider.accounts.disable : copy.provider.accounts.enable,
              )
            }
          >
            {busy === 'toggle' ? <Spinner /> : account.enabled ? copy.provider.accounts.disable : copy.provider.accounts.enable}
          </Button>
          <AlertDialog>
            <AlertDialogTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive"
                  disabled={busy !== null}
                >
                  {copy.provider.accounts.remove}
                </Button>
              }
            />
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {copy.provider.accounts.removeConfirmTitle}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {account.displayName} · {copy.provider.accounts.removeConfirmBody}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{copy.common.cancel}</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => run('remove', () => api.removeAccount(account.id), copy.provider.accounts.remove)}
                >
                  {copy.provider.accounts.remove}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </TableCell>
    </TableRow>
  )
}

function StartLogin({
  providerId,
  onSuccess,
}: {
  providerId: string
  onSuccess?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<BeginLoginResult | null>(null)
  const [phase, setPhase] = useState<'idle' | 'waiting' | 'success'>('idle')
  const [error, setError] = useState<string | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  const clearTimers = () => {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current)
      timeoutRef.current = null
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (pollRef.current !== null) clearInterval(pollRef.current)
      if (timeoutRef.current !== null) clearTimeout(timeoutRef.current)
      pollRef.current = null
      timeoutRef.current = null
    }
  }, [])

  const begin = async () => {
    setBusy(true)
    setError(null)
    clearTimers()
    try {
      const res = await api.beginLogin(providerId)
      if (!mountedRef.current) return
      setResult(res)
      setPhase('waiting')
      // Poll a few times so the operator sees completion without leaving.
      pollRef.current = setInterval(async () => {
        try {
          const status = await api.pollLogin(providerId, res.login_id)
          if (!mountedRef.current) return
          if (status.status === 'success') {
            clearTimers()
            setPhase('success')
            toast.success(
              `${copy.provider.accounts.login} · ${status.account && 'displayName' in status.account ? String(status.account.displayName) : ''}`,
            )
            onSuccess?.()
          } else if (status.status === 'error') {
            clearTimers()
            setError(status.error ?? copy.errors.generic)
          }
        } catch {
          clearTimers()
        }
      }, Math.max(1000, (res.poll_interval ?? 2) * 1000))
      timeoutRef.current = setTimeout(() => clearTimers(), 120_000)
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof ApiError ? err.message : copy.errors.generic)
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) {
          clearTimers()
          setResult(null)
          setPhase('idle')
          setError(null)
        }
      }}
    >
      <AlertDialogTrigger render={<Button size="sm">{copy.provider.accounts.add}</Button>} />
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {copy.provider.accounts.login} — {providerId}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {copy.provider.accounts.emptyDescription}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
        {result && phase !== 'idle' ? (
          <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
            {result.authorization_url ? (
              <a
                href={result.authorization_url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 font-medium text-primary hover:underline"
              >
                {copy.provider.accounts.login}
                <ExternalLinkIcon className="size-3.5" />
              </a>
            ) : (
              <p className="text-xs text-muted-foreground">
                {copy.provider.accounts.emptyDescription}
              </p>
            )}
            {phase === 'waiting' ? (
              <p className="text-xs text-muted-foreground">
                {copy.common.loading} ({copy.provider.accountTable.account} {result.login_id})…
              </p>
            ) : null}
            {phase === 'success' ? (
              <p className="text-xs text-success">
                {copy.provider.accounts.login} · {copy.provider.tabs.accounts}
              </p>
            ) : null}
          </div>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel>{copy.common.close}</AlertDialogCancel>
          {!result ? (
            <Button onClick={begin} disabled={busy}>
              {busy ? <Spinner data-icon="inline-start" /> : null}
              {copy.provider.accounts.login}
            </Button>
          ) : null}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

function ModelsSection({ providerId }: { providerId: string }) {
  const query = useQuery(() => api.providerModels(providerId), [providerId])
  const [search, setSearch] = useState('')
  const models = useMemo(() => query.data?.models ?? [], [query.data])
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return models
    return models.filter(
      (m) =>
        m.modelId.toLowerCase().includes(q) ||
        m.upstreamModel.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q),
    )
  }, [models, search])

  const copyModelId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id)
      toast.success(`${copy.common.copied}: ${id}`)
    } catch {
      toast.error(copy.errors.network)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">
          {copy.provider.modelTable.modelId} · /v1/models
        </p>
        <div className="flex items-center gap-2">
          <Input
            placeholder={copy.provider.models.emptyTitle}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-8 w-40 sm:w-56"
          />
        </div>
      </div>
      {query.error ? <SectionError message={query.error.message} onRetry={query.refetch} /> : null}
      {query.loading && models.length === 0 ? (
        <div className="flex flex-col gap-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-9 w-full" />
          ))}
        </div>
      ) : null}
      {!query.loading && filtered.length === 0 && !query.error ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>
              {search ? copy.provider.models.emptyTitle : copy.provider.models.emptyTitle}
            </EmptyTitle>
            <EmptyDescription>
              {search
                ? copy.common.retry
                : `POST /api/providers/${providerId}/sync-models`}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
      {filtered.length > 0 ? (
        <div className="-mx-3">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{copy.provider.modelTable.modelId}</TableHead>
                <TableHead className="hidden md:table-cell">{copy.provider.modelTable.upstream}</TableHead>
                <TableHead>{copy.provider.modelTable.capabilities}</TableHead>
                <TableHead className="hidden sm:table-cell">{copy.provider.modelTable.exposed}</TableHead>
                <TableHead className="w-px" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((m) => (
                <TableRow key={m.modelId}>
                  <TableCell className="max-w-56">
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-mono text-sm font-medium">{m.modelId}</span>
                      <span className="truncate text-2xs text-muted-foreground">{m.name}</span>
                    </div>
                  </TableCell>
                  <TableCell className="hidden max-w-48 md:table-cell">
                    <span className="block truncate font-mono text-2xs text-muted-foreground">
                      {m.upstreamModel}
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {m.capabilities.streaming ? <Badge variant="secondary">stream</Badge> : null}
                      {m.capabilities.vision ? <Badge variant="secondary">vision</Badge> : null}
                      {m.capabilities.toolCall ? <Badge variant="secondary">tools</Badge> : null}
                    </div>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    {m.enabled && m.exposedOnV1 ? (
                      <Badge variant="outline" className="text-success">
                        {copy.provider.modelTable.exposed}
                      </Badge>
                    ) : m.enabled ? (
                      <Badge variant="outline">{copy.provider.modelTable.exposed}</Badge>
                    ) : (
                      <Badge variant="outline" className="text-muted-foreground">
                        {copy.common.none}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      title={`${copy.common.copy} ${m.modelId}`}
                      aria-label={`${copy.common.copy} ${m.modelId}`}
                      onClick={() => copyModelId(m.modelId)}
                    >
                      <CopyIcon />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Credits / Quota
// ---------------------------------------------------------------------------

interface QuotaSectionProps {
  provider: ConsoleProvider
  accounts: Account[]
  accountsLoading: boolean
  accountsError: ApiError | Error | null
  refreshKey: number
  onRefresh: () => void
}

function QuotaSection(props: QuotaSectionProps) {
  if (!props.provider.capabilities.supportsQuota) {
    return <Unsupported feature={copy.provider.tabs.credits} />
  }
  return <QuotaSectionBody {...props} />
}

function QuotaSectionBody({
  provider,
  accounts,
  accountsLoading,
  accountsError,
  refreshKey,
  onRefresh,
}: QuotaSectionProps) {
  const quotasQuery = useQuery(() => api.providerQuotas(provider.id), [provider.id, refreshKey])
  const [syncStates, setSyncStates] = useState<Record<string, QuotaSyncState>>({})
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const quotaList = quotasQuery.data?.quotas
  const rows = useMemo(() => {
    const quotas = quotaList ?? []
    const quotaByAccount = new Map(quotas.map((quota) => [quota.accountId, quota]))
    const joined: Array<{ account: Account | null; quota: QuotaResource | null }> = accounts.map(
      (account) => ({ account, quota: quotaByAccount.get(account.id) ?? null }),
    )
    const knownAccounts = new Set(accounts.map((account) => account.id))
    for (const quota of quotas) {
      if (!knownAccounts.has(quota.accountId)) joined.push({ account: null, quota })
    }
    return joined
  }, [accounts, quotaList])

  const loading =
    (quotasQuery.loading && !quotasQuery.data) || (accountsLoading && accounts.length === 0)
  const error = quotasQuery.error ?? accountsError
  const syncQuota = async (accountId: string) => {
    setSyncStates((prev) => ({ ...prev, [accountId]: { status: 'queued' } }))
    try {
      const result = await triggerQuotaSyncAndWait(accountId, {
        shouldStop: () => !mountedRef.current,
        onState: (state) => {
          if (mountedRef.current) {
            setSyncStates((prev) => ({ ...prev, [accountId]: state }))
          }
        },
      })
      if (!mountedRef.current || result.stopped) return
      if (!result.ok) {
        const message = result.error ?? copy.provider.quotaSection.syncFailed
        setSyncStates((prev) => ({ ...prev, [accountId]: { status: 'failed', error: message } }))
        toast.error(message)
        return
      }
      setSyncStates((prev) => ({ ...prev, [accountId]: { status: 'done' } }))
      toast.success(copy.provider.quotaSection.synced)
      onRefresh()
    } catch (err) {
      if (!mountedRef.current) return
      const message =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : copy.provider.quotaSection.syncFailed
      setSyncStates((prev) => ({ ...prev, [accountId]: { status: 'failed', error: message } }))
      toast.error(message)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">
          {copy.provider.quotaSection.description}
        </p>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={onRefresh} disabled={loading}>
            {loading ? <Spinner data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}
            {copy.common.refresh}
          </Button>
        </div>
      </div>
      {error ? <SectionError message={error.message} onRetry={onRefresh} /> : null}
      {loading ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {Array.from({ length: 2 }).map((_, index) => (
            <Card key={index} className="gap-3 py-4">
              <CardContent className="flex flex-col gap-3 px-4">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-8 w-32" />
                <Skeleton className="h-3 w-full" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : null}
      {!loading && rows.length === 0 && !error ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{copy.home.quota.none}</EmptyTitle>
            <EmptyDescription>{copy.provider.quotaSection.description}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
      {!loading && rows.length > 0 ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {rows.map(({ account, quota }) => {
            const accountId = account?.id ?? quota?.accountId ?? ''
            return (
              <QuotaAccountCard
                key={accountId}
                account={account}
                quota={quota}
                syncState={syncStates[accountId] ?? { status: 'idle' }}
                onSync={syncQuota}
              />
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function QuotaAccountCard({
  account,
  quota,
  syncState,
  onSync,
}: {
  account: Account | null
  quota: QuotaResource | null
  syncState: QuotaSyncState
  onSync: (accountId: string) => void
}) {
  const accountId = account?.id ?? quota?.accountId ?? ''
  const displayName =
    account?.displayName || quota?.accountDisplayName || accountId || copy.common.unknown
  const status = account ? accountStatus(account.status) : null
  const { value } = quota
    ? formatQuota(quota.remaining, quota.total)
    : { value: copy.common.unknown }
  const hasNumericQuota = Boolean(
    quota && quota.known && (quota.remaining !== null || quota.total !== null),
  )
  const unit = quota ? quotaUnit(quota.raw) : null
  const source = quota ? quotaSource(quota.raw) : null
  const syncing = syncState.status === 'queued' || syncState.status === 'running'
  const disabled = !account || !account.enabled || syncing

  return (
    <Card className={`gap-3 py-4 ${account && !account.enabled ? 'opacity-70' : ''}`}>
      <CardHeader className="px-4">
        <CardTitle className="flex items-start justify-between gap-2 text-sm">
          <span className="flex min-w-0 flex-col">
            <span className="truncate">{displayName}</span>
            <span className="truncate font-mono text-2xs font-normal text-muted-foreground">
              {accountId}
            </span>
          </span>
          <span className="flex shrink-0 flex-wrap justify-end gap-1">
            {status ? (
              <StatusBadge label={status.label} severity={status.severity} size="sm" />
            ) : (
              <Badge variant="outline">{copy.common.unknown}</Badge>
            )}
            {account && !account.enabled && account.status !== 'disabled' ? (
              <Badge variant="outline">{copy.provider.accounts.disable}</Badge>
            ) : null}
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 px-4">
        <div className="flex items-baseline gap-1.5">
          <span
            className={`nums text-2xl font-semibold ${
              hasNumericQuota ? '' : 'text-muted-foreground'
            }`}
          >
            {hasNumericQuota ? value : copy.common.unknown}
          </span>
          {hasNumericQuota && unit ? (
            <span className="text-xs text-muted-foreground">{unit}</span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground">
          {quota && quota.lastUpdatedAt !== null ? (
            <span>{copy.time.updatedAt(formatTime(quota.lastUpdatedAt))}</span>
          ) : (
            <span className="text-warning">{copy.provider.quotaSection.syncNow}</span>
          )}
          {quota?.resetAt ? (
            <span>{formatReset(quota.resetAt)}</span>
          ) : (
            <span>{copy.home.quota.none}</span>
          )}
          <Badge variant="outline">
            {quota?.known ? copy.provider.tabs.credits : copy.common.unknown}
          </Badge>
          {source ? (
            <Badge variant="outline" className={source === 'cached' ? 'text-warning' : ''}>
              {source}
            </Badge>
          ) : null}
        </div>
        {account?.lastError ? (
          <p className="truncate text-2xs text-destructive" title={account.lastError}>
            {account.lastError}
          </p>
        ) : null}
        {syncState.error ? (
          <p className="text-2xs text-destructive" role="alert">
            {syncState.error}
          </p>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          className="w-fit"
          aria-label={`${copy.provider.quotaSection.syncNow} · ${displayName}`}
          disabled={disabled}
          onClick={() => account && onSync(account.id)}
        >
          {syncing ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <RefreshCwIcon data-icon="inline-start" />
          )}
          {syncState.status === 'queued'
            ? copy.provider.quotaSection.syncing
            : syncState.status === 'running'
              ? copy.provider.quotaSection.syncing
              : syncState.status === 'failed'
                ? copy.provider.quotaSection.syncNow
                : copy.provider.quotaSection.syncNow}
        </Button>
        {quota && quota.raw !== null && quota.raw !== undefined ? (
          <>
            <Separator className="my-1" />
            <details className="text-2xs text-muted-foreground">
              <summary className="cursor-pointer select-none hover:text-foreground">
                {copy.provider.quotaSection.title}
              </summary>
              <pre className="mt-2 max-h-40 overflow-auto rounded-md bg-muted/60 p-2 font-mono text-[11px] leading-relaxed">
                {JSON.stringify(quota.raw, null, 2)}
              </pre>
            </details>
          </>
        ) : null}
      </CardContent>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Auto claim
// ---------------------------------------------------------------------------

function ClaimSection({ provider }: { provider: ConsoleProvider }) {
  const query = useQuery(() => api.providerClaims(provider.id), [provider.id])
  const jobs = query.data?.claims ?? []
  const providerStates = normalizeProviderClaimStatus(query.data?.providerStatus)
  const claim = provider.claim
  const coreManaged = provider.capabilities.supportsCredits

  // An extension-managed provider (e.g. plan claims) reports state through
  // providerStatus instead of core credit_claim jobs; either source keeps the
  // view alive, and only a provider with neither gets the unsupported mark.
  if (!coreManaged && providerStates.length === 0 && !query.loading) {
    return <Unsupported feature={copy.provider.tabs.claim} />
  }

  const recent = jobs.slice(0, 10)
  const latestOutcomeState = providerStates.find((state) => state.lastOutcome)

  return (
    <div className="flex flex-col gap-4">
      {query.error ? <SectionError message={query.error.message} onRetry={query.refetch} /> : null}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Card className="gap-3 py-4">
          <CardContent className="px-4">
            <DataPoint label={copy.provider.claimSection.schedulerJob}>
              {coreManaged
                ? copy.provider.claimSection.schedulerJobCore
                : copy.provider.claimSection.schedulerJobExtension}
            </DataPoint>
            <p className="mt-1 text-2xs text-muted-foreground">
              {coreManaged
                ? copy.provider.claimSection.schedulerJobCoreHint
                : copy.provider.claimSection.schedulerJobExtensionHint}
            </p>
          </CardContent>
        </Card>
        <Card className="gap-3 py-4">
          <CardContent className="px-4">
            <DataPoint label={copy.provider.claimSection.lastOutcome}>
              {latestOutcomeState ? (
                renderClaimOutcome(latestOutcomeState.lastOutcome)
              ) : claim.hasHistory ? (
                <span className="flex items-center gap-2">
                  {claim.lastOutcome?.kind ?? copy.common.unknown}
                  {claim.lastOutcome?.credit !== undefined ? (
                    <span className="text-success">+{claim.lastOutcome.credit}</span>
                  ) : null}
                </span>
              ) : (
                <span className="text-muted-foreground">{copy.provider.claimSection.noHistory}</span>
              )}
            </DataPoint>
            <p className="mt-1 text-2xs text-muted-foreground">
              {claim.lastAttemptAt ? formatTime(claim.lastAttemptAt) : copy.provider.claimSection.noHistory}
            </p>
          </CardContent>
        </Card>
        <Card className="gap-3 py-4">
          <CardContent className="px-4">
            <DataPoint label={copy.provider.claimSection.jobHistory}>
              {jobs.length > 0 ? `${jobs.length}` : '—'}
            </DataPoint>
            <p className="mt-1 text-2xs text-muted-foreground">
              {coreManaged
                ? copy.provider.claimSection.jobHistoryCoreHint
                : copy.provider.claimSection.jobHistoryExtensionHint}
            </p>
          </CardContent>
        </Card>
      </div>

      {providerStates.length > 0 ? (
        <div className="-mx-3">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{copy.provider.claimSection.stateTable.account}</TableHead>
                <TableHead>{copy.provider.claimSection.stateTable.state}</TableHead>
                <TableHead className="hidden md:table-cell">
                  {copy.provider.claimSection.stateTable.lastResult}
                </TableHead>
                <TableHead className="hidden md:table-cell">
                  {copy.provider.claimSection.stateTable.nextAttempt}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {providerStates.map((state) => (
                <TableRow key={state.accountId}>
                  <TableCell className="max-w-40 truncate font-mono text-2xs">{state.accountId}</TableCell>
                  <TableCell>{renderClaimState(state)}</TableCell>
                  <TableCell className="hidden max-w-64 truncate text-2xs md:table-cell">
                    {state.error ?? renderClaimOutcome(state.lastOutcome)}
                  </TableCell>
                  <TableCell className="nums hidden text-sm text-muted-foreground md:table-cell">
                    {state.running && state.holdUntil ? formatTime(state.holdUntil) : '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}

      {recent.length > 0 ? (
        <div className="-mx-3">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{copy.provider.accountTable.account}</TableHead>
                <TableHead>{copy.common.status}</TableHead>
                <TableHead className="hidden md:table-cell">{copy.provider.claimSection.lastAttempt}</TableHead>
                <TableHead className="hidden md:table-cell">{copy.provider.claimSection.lastOutcome}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {recent.map((job) => {
                const result = job.resultJson ? safeParse(job.resultJson) : null
                return (
                  <TableRow key={job.id}>
                    <TableCell className="max-w-40 truncate font-mono text-2xs">{job.accountId ?? '—'}</TableCell>
                    <TableCell>
                      <StatusBadge
                        label={job.status}
                        severity={
                          job.status === 'done'
                            ? 'ok'
                            : job.status === 'failed'
                              ? 'error'
                              : 'neutral'
                        }
                        size="sm"
                      />
                    </TableCell>
                    <TableCell className="nums hidden text-sm text-muted-foreground md:table-cell">
                      {formatTime(job.scheduledAt)}
                    </TableCell>
                    <TableCell className="hidden max-w-56 truncate text-2xs text-muted-foreground md:table-cell">
                      {result ? JSON.stringify(result) : (job.error ?? '—')}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      ) : coreManaged ? (
        <p className="text-sm text-muted-foreground">{copy.provider.claimSection.noHistory}</p>
      ) : null}

      {!coreManaged && providerStates.length === 0 && !query.loading ? (
        <p className="text-sm text-muted-foreground">{copy.provider.claimSection.extensionNoState}</p>
      ) : null}
    </div>
  )
}

/** Compact badge for one extension-reported account state. */
function renderClaimState(state: ProviderClaimAccountState) {
  if (state.error) {
    return <StatusBadge label={copy.provider.claimSection.stateUnreachable} severity="error" size="sm" />
  }
  if (state.running === false) {
    return (
      <StatusBadge
        label={state.stoppedReason ?? copy.provider.claimSection.stateStopped}
        severity="warn"
        size="sm"
      />
    )
  }
  if (state.lastOutcome && state.lastOutcome.ok === false) {
    return (
      <StatusBadge
        label={state.lastOutcome.failureKind ?? copy.provider.claimSection.stateFailed}
        severity="error"
        size="sm"
      />
    )
  }
  if (state.lastOutcome?.ok) {
    return <StatusBadge label={copy.provider.claimSection.stateClaimed} severity="ok" size="sm" />
  }
  return <StatusBadge label={copy.provider.claimSection.stateWaiting} severity="neutral" size="sm" />
}

/** One-line description of a claim outcome (success plan or failure reason). */
function renderClaimOutcome(outcome: ProviderClaimAccountState['lastOutcome'] | undefined) {
  if (!outcome) return '—'
  if (outcome.ok) {
    const ends =
      outcome.endsAt !== undefined
        ? copy.provider.claimSection.claimedUntil(formatTime(outcome.endsAt * 1000))
        : ''
    return copy.provider.claimSection.claimedOutcome(outcome.planId ?? '', ends)
  }
  return [outcome.failureKind, outcome.code !== undefined ? `(${outcome.code})` : '', outcome.message]
    .filter((part) => part !== undefined && part !== '')
    .join(' ')
}

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

function Unsupported({ feature }: { feature: string }) {
  return (
    <Alert>
      <TriangleAlertIcon />
      <AlertTitle>{feature}</AlertTitle>
      <AlertDescription>{copy.provider.quotaNA}</AlertDescription>
    </Alert>
  )
}

function SectionError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Alert variant="destructive">
      <TriangleAlertIcon />
      <AlertTitle>{copy.errors.generic}</AlertTitle>
      <AlertDescription className="flex flex-wrap items-center gap-3">
        <span>{message}</span>
        <Button variant="outline" size="sm" onClick={onRetry}>
          {copy.common.retry}
        </Button>
      </AlertDescription>
    </Alert>
  )
}
