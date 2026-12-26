/**
 * Extensions management page (docs/EXTENSION_LIFECYCLE.md §5, M0 stage G).
 *
 * List view: every installed extension with its THREE states (install /
 * runtime / health) kept visibly separate, owned model services, and lifecycle
 * actions. Detail view: version/state summary, model services, operator-facing
 * error explanations, and per-provider manifest actions rendered as dynamic
 * forms driven purely by the declared inputSchema.
 *
 * Safety model: remove keeps the data volume (the core offers no data
 * deletion); install/upgrade only offer trusted candidates from the core;
 * every destructive verb asks for confirmation.
 *
 * Copy rule: this page is for operators, not extension authors. Container
 * addresses, manifests, conformance, token rotation and registry internals stay
 * behind the collapsed "technical details" blocks (or in the server logs).
 */
import * as React from 'react'
import { extensionsApi } from '@/lib/api'
import type { ExtensionRecord, ManifestAction } from '@/lib/api'
import { useQuery } from '@/lib/use-query'
import {
  extensionNextAction,
  healthState,
  installState,
  runtimeState,
  type StatusView,
} from '@/lib/status'
import {
  describeExtensionError,
  describeStoredError,
} from '@/lib/extension-errors'
import { copy } from '@/lib/copy'
import { StatusBadge, LabeledStatus, Notice } from '@/components/console/status'
import { PageHeader } from '@/components/console/page-header'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import {
  ArrowLeftIcon,
  PackageIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SquareIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from 'lucide-react'

type LifecycleVerb = 'start' | 'restart' | 'stop' | 'remove'

interface LifecycleRequest {
  verb: LifecycleVerb
  id: string
}

// ---------------------------------------------------------------------------
// List view
// ---------------------------------------------------------------------------

export function ExtensionsPage({ onOpen }: { onOpen: (id: string) => void }) {
  const list = useQuery(() => extensionsApi.list(), [])
  const [confirm, setConfirm] = React.useState<LifecycleRequest | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [reloadingId, setReloadingId] = React.useState<string | null>(null)
  const [installOpen, setInstallOpen] = React.useState(false)

  const runLifecycle = async () => {
    if (!confirm) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      if (confirm.verb === 'start' || confirm.verb === 'restart') {
        await extensionsApi.restart(confirm.id)
      } else if (confirm.verb === 'stop') {
        await extensionsApi.stop(confirm.id)
      } else {
        await extensionsApi.remove(confirm.id)
      }
      setNotice(lifecycleNotice(confirm))
      setConfirm(null)
      list.refetch()
    } catch (err) {
      setError(err)
      // Close the confirmation so the explanation is not hidden behind the modal.
      setConfirm(null)
    } finally {
      setBusy(false)
    }
  }

  const reload = async (id: string) => {
    if (reloadingId) return
    setReloadingId(id)
    setError(null)
    setNotice(null)
    try {
      const res = await extensionsApi.reload(id)
      setNotice(copy.extensions.reloadedWithId(id, res.providers.length))
      list.refetch()
    } catch (err) {
      setError(err)
    } finally {
      setReloadingId(null)
    }
  }

  const extensions = list.data?.extensions ?? []
  const firstLoad = list.loading && !list.data

  return (
    <div className="flex flex-col">
      <PageHeader
        title={copy.extensions.title}
        description={copy.extensions.description}
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={() => list.refetch()}
              disabled={list.loading}
            >
              <RefreshCwIcon data-icon="inline-start" /> {copy.common.refresh}
            </Button>
            <Button size="sm" onClick={() => setInstallOpen(true)} disabled={firstLoad}>
              <PlusIcon data-icon="inline-start" /> {copy.extensions.install}
            </Button>
          </>
        }
      />

      {error ? (
        <ErrorNotice
          title={copy.extensions.actionError}
          explanation={describeExtensionError(error)}
          onDismiss={() => setError(null)}
        />
      ) : null}
      {notice ? (
        <Notice tone="success" className="mb-4" onDismiss={() => setNotice(null)} dismissLabel={copy.common.close}>
          {notice}
        </Notice>
      ) : null}

      {firstLoad ? <LoadingCard text={copy.extensions.loading} /> : null}

      {!firstLoad && list.error ? (
        <ErrorNotice
          title={copy.extensions.loadError}
          explanation={describeExtensionError(list.error, 'load')}
          onRetry={() => list.refetch()}
        />
      ) : null}

      {!firstLoad && list.data && list.data.skipped > 0 ? (
        <Notice tone="warning" className="mb-4">
          {copy.extensions.skipped(list.data.skipped)}
        </Notice>
      ) : null}

      {!firstLoad && list.data && extensions.length === 0 ? (
        <EmptyExtensions onInstall={() => setInstallOpen(true)} />
      ) : null}

      {!firstLoad && extensions.length > 0 ? (
        <div className="-mx-3 flex flex-col">
          {extensions.map((ext) => (
            <ExtensionCard
              key={ext.extensionId}
              ext={ext}
              busy={busy || reloadingId === ext.extensionId}
              reloading={reloadingId === ext.extensionId}
              onOpen={onOpen}
              onReload={() => void reload(ext.extensionId)}
              onAction={(verb) => setConfirm({ verb, id: ext.extensionId })}
            />
          ))}
        </div>
      ) : null}

      <LifecycleDialog
        request={confirm}
        busy={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={runLifecycle}
      />

      <InstallDialog
        open={installOpen}
        onClose={() => setInstallOpen(false)}
        onInstalled={(id) => {
          setInstallOpen(false)
          setNotice(copy.extensions.installed(id))
          list.refetch()
        }}
      />
    </div>
  )
}

function ExtensionCard({
  ext,
  busy,
  reloading,
  onOpen,
  onReload,
  onAction,
}: {
  ext: ExtensionRecord
  busy: boolean
  reloading: boolean
  onOpen: (id: string) => void
  onReload: () => void
  onAction: (verb: 'start' | 'restart' | 'stop' | 'remove') => void
}) {
  const next = extensionNextAction(ext)
  const inst = installState(ext.installState)
  const run = runtimeState(ext.runtimeState)
  const health = healthState(ext.healthState)
  const storedError = ext.lastError ? describeStoredError(ext.lastError) : null
  const canRestart = ext.installState !== 'failed'
  const canStop = ext.runtimeState !== 'stopped' && ext.installState !== 'failed'

  return (
    // A row, not a card: extensions are a list to scan, and the three states
    // plus actions fit a two-line row without boxes inside boxes.
    <div className="group flex flex-col gap-3 border-b border-border-subtle py-4 first:pt-1 last:border-0 hover:bg-muted/25">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 pl-3">
        <button
          type="button"
          className="flex min-w-0 items-start gap-2.5 text-left"
          onClick={() => onOpen(ext.extensionId)}
          aria-label={copy.extensions.detail.viewDetail(ext.name)}
        >
          <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-sm bg-secondary text-secondary-foreground">
            <PackageIcon className="size-3.5" />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium group-hover:text-primary">
              {ext.name}
            </span>
            <span className="truncate text-2xs text-muted-foreground">
              {ext.version ? `${copy.common.version} ${ext.version}` : copy.common.versionUnknown}
            </span>
          </span>
        </button>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <StatusBadge label={inst.label} severity={inst.severity} size="sm" />
          <LabeledStatus
            label={copy.extensions.status.runtime}
            value={run.label}
            severity={run.severity}
            size="sm"
          />
          <LabeledStatus
            label={copy.extensions.status.health}
            value={health.label}
            severity={health.severity}
            size="sm"
          />
        </div>
      </div>

      <div className="flex flex-col gap-2 pl-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {ext.providers.length === 0 ? (
            <span className="text-2xs text-muted-foreground">{copy.extensions.status.noProviders}</span>
          ) : (
            <>
              <span className="text-2xs text-muted-foreground">{copy.extensions.status.modelServices}：</span>
              {ext.providers.map((p) => (
                <Badge key={p} variant="secondary" className="font-mono text-2xs">
                  {p}
                </Badge>
              ))}
            </>
          )}
          {!ext.providersRegistered && ext.providers.length > 0 ? (
            <StatusBadge
              label={copy.extensions.status.notRegistered}
              severity="warn"
              size="sm"
            />
          ) : null}
        </div>

        {storedError ? (
          <p className="line-clamp-2 text-2xs text-destructive">{storedError.summary}</p>
        ) : null}
        {!ext.complete ? (
          <p className="text-2xs text-warning">{copy.extensions.incompleteData}</p>
        ) : null}

        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="outline" onClick={() => onOpen(ext.extensionId)}>
            {copy.extensions.actions.view}
          </Button>
          {next === 'start' ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction('start')}>
              <PlayIcon data-icon="inline-start" /> {copy.extensions.actions.start}
            </Button>
          ) : null}
          {next === 'reload' ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={onReload}>
              {reloading ? <Spinner data-icon="inline-start" /> : <RotateCwIcon data-icon="inline-start" />}
              {copy.extensions.actions.reload}
            </Button>
          ) : null}
          {next !== 'start' && canRestart ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction('restart')}>
              {copy.extensions.actions.restart}
            </Button>
          ) : null}
          {canStop ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction('stop')}>
              {copy.extensions.actions.stop}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive"
            disabled={busy}
            onClick={() => onAction('remove')}
          >
            {copy.extensions.actions.remove}
          </Button>
        </div>
      </div>
    </div>
  )
}

function EmptyExtensions({ onInstall }: { onInstall: () => void }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <PackageIcon />
        </EmptyMedia>
        <EmptyTitle>{copy.extensions.emptyTitle}</EmptyTitle>
        <EmptyDescription>{copy.extensions.emptyDescription}</EmptyDescription>
      </EmptyHeader>
      <Button size="sm" onClick={onInstall}>
        <PlusIcon data-icon="inline-start" /> {copy.extensions.install}
      </Button>
    </Empty>
  )
}

/**
 * Install an extension by naming its image.
 *
 * The core probes the image for the extension information it serves and runs
 * the normal install path, so the operator does not extract or paste JSON by
 * hand. Validation stays server-side (trusted image source, version match,
 * start and health check).
 */
function InstallDialog({
  open,
  onClose,
  onInstalled,
}: {
  open: boolean
  onClose: () => void
  onInstalled: (id: string) => void
}) {
  const [repo, setRepo] = React.useState('local/gateway-extension-')
  const [tag, setTag] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)

  const reset = () => {
    setRepo('local/gateway-extension-')
    setTag('')
    setError(null)
    setBusy(false)
  }

  const close = () => {
    if (busy) return
    reset()
    onClose()
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!repo.trim() || !tag.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await extensionsApi.installFromImage({ repo: repo.trim(), tag: tag.trim() })
      onInstalled(result.extensionId)
      reset()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const explanation = error ? describeExtensionError(error, 'install') : null

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{copy.extensions.installTitle}</DialogTitle>
          <DialogDescription>{copy.extensions.installDescription}</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-3" onSubmit={submit}>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ext-repo">{copy.extensions.repoLabel}</Label>
            <Input
              id="ext-repo"
              placeholder="local/gateway-extension-minimax"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              autoFocus
              disabled={busy}
            />
            <p className="text-xs text-muted-foreground">
              <code className="font-mono">local/gateway-extension-</code>
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ext-tag">{copy.extensions.tagLabel}</Label>
            <Input
              id="ext-tag"
              placeholder="1.0.14"
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              disabled={busy}
            />
            <p className="text-xs text-muted-foreground">{copy.extensions.tagHint}</p>
          </div>
          {explanation ? (
            <div
              role="alert"
              className="flex flex-col gap-1 rounded-md border border-destructive/25 bg-destructive/12 p-2 text-sm text-destructive"
            >
              <span className="font-medium">{explanation.summary}</span>
              <span className="text-xs">{explanation.hint}</span>
              <TechnicalDetails detail={explanation.detail} />
            </div>
          ) : null}
          {busy ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner /> {copy.extensions.installing}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} disabled={busy}>
              {copy.common.cancel}
            </Button>
            <Button type="submit" disabled={busy || !repo.trim() || !tag.trim()}>
              {busy ? <Spinner data-icon="inline-start" /> : null}
              {copy.extensions.install}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Detail view
// ---------------------------------------------------------------------------

export function ExtensionDetailPage({ id, onBack }: { id: string; onBack: () => void }) {
  const detail = useQuery(() => extensionsApi.detail(id), [id])
  const [confirm, setConfirm] = React.useState<LifecycleRequest | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [reloading, setReloading] = React.useState(false)

  const runLifecycle = async () => {
    if (!confirm) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      if (confirm.verb === 'start' || confirm.verb === 'restart') {
        await extensionsApi.restart(confirm.id)
      } else if (confirm.verb === 'stop') {
        await extensionsApi.stop(confirm.id)
      } else {
        await extensionsApi.remove(confirm.id)
      }
      setNotice(lifecycleNotice(confirm))
      setConfirm(null)
      if (confirm.verb === 'remove') {
        onBack()
        return
      }
      detail.refetch()
    } catch (err) {
      setError(err)
      // Close the confirmation so the explanation is not hidden behind the modal.
      setConfirm(null)
    } finally {
      setBusy(false)
    }
  }

  const reload = async () => {
    if (reloading || !detail.data) return
    setReloading(true)
    setError(null)
    setNotice(null)
    try {
      const res = await extensionsApi.reload(detail.data.extensionId)
      setNotice(`已重新加载模型服务（${res.providers.length} 项）。`)
      detail.refetch()
    } catch (err) {
      setError(err)
    } finally {
      setReloading(false)
    }
  }

  if (detail.loading && !detail.data) return <DetailLoading onBack={onBack} />
  if (detail.error && !detail.data) {
    return (
      <div className="flex flex-col gap-6">
        <BackButton onBack={onBack} />
        <ErrorNotice
          title="无法打开扩展"
          explanation={describeExtensionError(detail.error, 'load')}
          onRetry={() => detail.refetch()}
          onBack={onBack}
        />
      </div>
    )
  }

  const ext = detail.data
  if (!ext) return <DetailLoading onBack={onBack} />

  const inst = installState(ext.installState)
  const run = runtimeState(ext.runtimeState)
  const health = healthState(ext.healthState)
  const next = extensionNextAction(ext)
  const storedError = ext.lastError ? describeStoredError(ext.lastError) : null
  const canRestart = ext.installState !== 'failed'
  const canStop = ext.runtimeState !== 'stopped' && ext.installState !== 'failed'
  const canReload = ext.installState === 'installed' && ext.runtimeState !== 'stopped'

  return (
    <div className="flex flex-col gap-6">
      <div>
        <BackButton onBack={onBack} />
      </div>

      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2.5">
            {ext.name}
            <StatusBadge label={inst.label} severity={inst.severity} size="sm" />
          </span>
        }
        description={
          <>
            {copy.common.version} {ext.version ?? copy.common.versionUnknown} ·{' '}
            {copy.extensions.detail.installedAt(formatInstalledAt(ext.installedAt))}
            {ext.name !== ext.extensionId ? (
              <span className="block">
                {copy.extensions.detail.extensionIdLabel}：
                <span className="font-mono">{ext.extensionId}</span>
              </span>
            ) : null}
          </>
        }
        actions={
          <>
            {next === 'start' ? (
              <Button size="sm" disabled={busy} onClick={() => setConfirm({ verb: 'start', id: ext.extensionId })}>
                <PlayIcon data-icon="inline-start" /> {copy.extensions.actions.start}
              </Button>
            ) : null}
            {next !== 'start' && canRestart ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setConfirm({ verb: 'restart', id: ext.extensionId })}
              >
                <RotateCwIcon data-icon="inline-start" /> {copy.extensions.actions.restart}
              </Button>
            ) : null}
            {canStop ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setConfirm({ verb: 'stop', id: ext.extensionId })}
              >
                <SquareIcon data-icon="inline-start" /> {copy.extensions.actions.stop}
              </Button>
            ) : null}
            {canReload ? (
              <Button
                size="sm"
                variant={ext.providersRegistered ? 'outline' : 'default'}
                disabled={busy || reloading}
                onClick={() => void reload()}
              >
                {reloading ? <Spinner data-icon="inline-start" /> : <RotateCwIcon data-icon="inline-start" />}
                {copy.extensions.actions.reload}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive"
              disabled={busy}
              onClick={() => setConfirm({ verb: 'remove', id: ext.extensionId })}
            >
              <Trash2Icon data-icon="inline-start" /> {copy.extensions.actions.remove}
            </Button>
          </>
        }
      />

      {error ? (
        <ErrorNotice
          title={copy.extensions.actionError}
          explanation={describeExtensionError(error)}
          onDismiss={() => setError(null)}
        />
      ) : null}
      {notice ? (
        <Notice tone="success" onDismiss={() => setNotice(null)} dismissLabel={copy.common.close}>
          {notice}
        </Notice>
      ) : null}

      {!ext.complete ? (
        <Alert className="p-3">
          <TriangleAlertIcon />
          <AlertTitle>{copy.extensions.incompleteTitle}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span>{copy.extensions.incompleteDescription}</span>
            <Button size="sm" variant="outline" onClick={() => detail.refetch()} disabled={detail.loading}>
              {copy.common.refresh}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <section aria-label={copy.extensions.detail.currentStatus}>
        <div className="rule mb-4" />
        <div className="grid gap-4 sm:grid-cols-3">
          <StateStat label={copy.extensions.status.install} view={inst} hint={copy.extensions.status.installHint} />
          <StateStat label={copy.extensions.status.runtime} view={run} hint={copy.extensions.status.runtimeHint} />
          <StateStat label={copy.extensions.status.health} view={health} hint={copy.extensions.status.healthHint} />
        </div>
      </section>

      <section aria-label={copy.extensions.detail.modelServices}>
        <div className="rule mb-4" />
        <div className="flex flex-col gap-2.5">
          <h2 className="text-base font-medium">{copy.extensions.detail.modelServices}</h2>
          <p className="text-xs text-muted-foreground">
            {ext.providers.length === 0
              ? copy.extensions.detail.modelServicesEmpty
              : copy.extensions.detail.modelServicesSome}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {ext.providers.map((p) => (
              <a
                key={p}
                href={`#/providers/${encodeURIComponent(p)}`}
                title={copy.extensions.detail.viewModels(p)}
                className="transition-colors"
              >
                <Badge variant="secondary" className="font-mono hover:bg-primary/15">
                  {p}
                </Badge>
              </a>
            ))}
          </div>
          {ext.providers.length > 0 ? (
            <p className="text-2xs text-muted-foreground">{registrationHint(ext)}</p>
          ) : null}
          {!ext.providersRegistered && canReload ? (
            <div>
              <Button size="sm" variant="outline" onClick={() => void reload()} disabled={reloading}>
                {reloading ? <Spinner data-icon="inline-start" /> : <RotateCwIcon data-icon="inline-start" />}
                {copy.extensions.actions.reload}
              </Button>
            </div>
          ) : null}
        </div>
      </section>

      {storedError ? (
        <section aria-label={copy.extensions.detail.lastError}>
          <div className="rule mb-4" />
          <div className="flex flex-col gap-2">
            <h2 className="text-base font-medium">{copy.extensions.detail.lastError}</h2>
            <p className="text-sm font-medium text-destructive">{storedError.summary}</p>
            <p className="text-sm text-muted-foreground">{storedError.hint}</p>
            <TechnicalDetails detail={storedError.detail} />
          </div>
        </section>
      ) : null}

      {ext.providers.map((p) => (
        <ProviderActionsCard key={p} extensionId={ext.extensionId} providerId={p} />
      ))}

      <details className="rounded-md border border-border-subtle px-3 py-2 text-sm">
        <summary className="cursor-pointer select-none text-muted-foreground">
          {copy.extensions.detail.technical}
        </summary>
        <dl className="mt-3 grid gap-2 text-xs sm:grid-cols-2">
          <InfoRow label={copy.extensions.detail.techId} value={ext.extensionId} mono />
          <InfoRow
            label={copy.extensions.detail.techImage}
            value={`${ext.image.repo ?? copy.common.unknown}:${ext.image.tag ?? copy.common.unknown}`}
            mono
          />
          <InfoRow label={copy.extensions.detail.techDigest} value={ext.image.digest ?? copy.common.unknown} mono />
          <InfoRow label={copy.extensions.detail.techRawInstall} value={ext.installState} mono />
        </dl>
      </details>

      <LifecycleDialog
        request={confirm}
        busy={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={runLifecycle}
      />
    </div>
  )
}

function registrationHint(ext: ExtensionRecord): string {
  if (ext.providers.length === 0) return copy.extensions.detail.modelServicesEmpty
  if (ext.providersRegistered) return '所有模型服务均已接入网关，可以正常使用。'
  if (ext.runtimeState === 'stopped') return '扩展当前未运行，启动后模型服务会自动接入。'
  if (ext.installState === 'failed') {
    return '扩展未能成功启动，模型服务暂不可用。可以先尝试重启，或查看下方错误信息。'
  }
  return '有模型服务尚未接入网关。如果刚刚安装或升级了扩展，请点击「重载服务」。'
}

function DetailLoading({ onBack }: { onBack: () => void }) {
  return (
    <div className="flex flex-col gap-6">
      <div>
        <BackButton onBack={onBack} />
      </div>
      <LoadingCard text={copy.extensions.detail.loading} />
    </div>
  )
}

function StateStat({ label, view, hint }: { label: string; view: StatusView; hint: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-2xs text-muted-foreground">{label}</span>
      <StatusBadge label={view.label} severity={view.severity} />
      <span className="text-2xs text-muted-foreground">{hint}</span>
    </div>
  )
}

/**
 * Manifest-driven actions for one provider: the form is generated from the
 * declared inputSchema (string/number/boolean properties), the result rendered
 * as returned data. No provider-specific UI branches.
 */
function ProviderActionsCard({
  extensionId,
  providerId,
}: {
  extensionId: string
  providerId: string
}) {
  const actions = useQuery(() => extensionsApi.actions(extensionId, providerId), [
    extensionId,
    providerId,
  ])
  const [active, setActive] = React.useState<ManifestAction | null>(null)

  if (actions.loading && !actions.data) {
    return <LoadingCard text={copy.extensions.detail.noActionsFor(providerId)} />
  }
  if (actions.error) {
    return (
      <section aria-label={`${copy.extensions.detail.availableActions} · ${providerId}`}>
        <div className="rule mb-4" />
        <h2 className="mb-2 text-base font-medium">
          {copy.extensions.detail.availableActions} · <span className="font-mono">{providerId}</span>
        </h2>
        <ErrorNotice
          title={copy.extensions.detail.actionsLoadError}
          explanation={describeExtensionError(actions.error, 'load')}
          onRetry={() => actions.refetch()}
        />
      </section>
    )
  }
  const declared = actions.data?.actions ?? []
  if (declared.length === 0) {
    return (
      <section aria-label={`${copy.extensions.detail.availableActions} · ${providerId}`}>
        <div className="rule mb-4" />
        <h2 className="mb-2 text-base font-medium">
          {copy.extensions.detail.availableActions} · <span className="font-mono">{providerId}</span>
        </h2>
        <p className="text-sm text-muted-foreground">{copy.extensions.detail.noActions}</p>
      </section>
    )
  }

  return (
    <section aria-label={`${copy.extensions.detail.availableActions} · ${providerId}`}>
      <div className="rule mb-4" />
      <h2 className="text-base font-medium">
        {copy.extensions.detail.availableActions} · <span className="font-mono">{providerId}</span>
      </h2>
      <p className="mb-3 mt-1 text-xs text-muted-foreground">{copy.extensions.detail.actionsHint}</p>
      <div className="flex flex-wrap gap-2">
        {declared.map((a) => (
          <Button key={a.id} size="sm" variant="outline" onClick={() => setActive(a)}>
            {a.title ?? a.id}
            {a.sideEffects === 'mutating' ? <span className="ml-1.5 text-xs text-warning">*</span> : null}
          </Button>
        ))}
      </div>
      {active ? (
        <ActionDialog
          key={active.id}
          action={active}
          extensionId={extensionId}
          providerId={providerId}
          onClose={() => setActive(null)}
        />
      ) : null}
    </section>
  )
}

/** Primitive JSON-schema form: covers the types manifest actions use. */
function ActionDialog({
  action,
  extensionId,
  providerId,
  onClose,
}: {
  action: ManifestAction
  extensionId: string
  providerId: string
  onClose: () => void
}) {
  const [values, setValues] = React.useState<Record<string, string>>({})
  const [accountId, setAccountId] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [validation, setValidation] = React.useState<string | null>(null)
  const [error, setError] = React.useState<unknown>(null)
  const [result, setResult] = React.useState<{ value: unknown } | null>(null)

  const props = objectProperties(action.inputSchema)
  const title = action.title ?? action.id
  const mutating = action.sideEffects === 'mutating'
  const oneShot = action.sideEffects === 'one-shot'
  const explanation = error ? describeExtensionError(error) : null

  const close = () => {
    if (busy) return
    onClose()
  }

  const submit = async () => {
    if (busy) return
    const missing = props
      .filter(([key]) => isRequired(action.inputSchema, key) && (values[key] ?? '').trim() === '')
      .map(([key, prop]) => propertyLabel(key, prop))
    if (missing.length > 0) {
      setValidation(`请填写：${missing.join('、')}`)
      return
    }
    setValidation(null)
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const payload: Record<string, unknown> = {}
      const propMap = new Map(props)
      for (const [key, raw] of Object.entries(values)) {
        if (raw === '') continue
        const type = propMap.get(key)?.type ?? 'string'
        payload[key] =
          type === 'number' || type === 'integer'
            ? Number(raw)
            : type === 'boolean'
              ? raw === 'true'
              : raw
      }
      const res = await extensionsApi.invokeAction(extensionId, providerId, action.id, {
        accountId: accountId || undefined,
        payload,
      })
      setResult({ value: res.result })
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogContent className="max-h-[85svh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {action.description ?? `执行「${title}」，结果会显示在这里。`}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {mutating ? (
            <Notice tone="warning">{copy.extensions.actions.mutateWarning}</Notice>
          ) : null}
          {oneShot ? (
            <Notice tone="warning">{copy.extensions.actions.oneShotWarning}</Notice>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="action-account">{copy.extensions.actions.accountOptional}</Label>
            <Input
              id="action-account"
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
              placeholder={copy.extensions.actions.accountPlaceholder}
              disabled={busy}
            />
          </div>
          {props.map(([key, prop]) => (
            <div key={key} className="flex flex-col gap-1.5">
              <Label htmlFor={`action-${key}`}>
                {propertyLabel(key, prop)}
                {isRequired(action.inputSchema, key) ? ' *' : ''}
              </Label>
              {prop.type === 'boolean' ? (
                <select
                  id={`action-${key}`}
                  className="h-9 rounded-md border border-input bg-transparent px-3 text-sm"
                  value={values[key] ?? ''}
                  onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
                  disabled={busy}
                >
                  <option value="">默认</option>
                  <option value="true">是</option>
                  <option value="false">否</option>
                </select>
              ) : (
                <Input
                  id={`action-${key}`}
                  type={prop.type === 'number' || prop.type === 'integer' ? 'number' : 'text'}
                  value={values[key] ?? ''}
                  onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
                  placeholder={prop.type === 'string' ? '可选' : undefined}
                  disabled={busy}
                />
              )}
            </div>
          ))}
          {validation ? (
            <p className="text-sm text-destructive" role="alert">
              {validation}
            </p>
          ) : null}
          {explanation ? (
            <div
              role="alert"
              className="flex flex-col gap-1 rounded-md border border-destructive/25 bg-destructive/12 p-2 text-sm text-destructive"
            >
              <span className="font-medium">{explanation.summary}</span>
              <span className="text-xs">{explanation.hint}</span>
              <TechnicalDetails detail={explanation.detail} />
            </div>
          ) : null}
          {result ? (
            <div className="rounded-md border border-border-subtle bg-muted/40 p-3">
              <p className="mb-1 text-xs font-medium text-muted-foreground">
                {copy.extensions.actions.result}
              </p>
              {result.value === null || result.value === undefined ? (
                <p className="text-sm">{copy.extensions.actions.resultEmpty}</p>
              ) : (
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs">
                  {typeof result.value === 'string'
                    ? result.value
                    : JSON.stringify(result.value, null, 2)}
                </pre>
              )}
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy}>
            {copy.common.close}
          </Button>
          <Button onClick={submit} disabled={busy}>
            {busy ? <Spinner data-icon="inline-start" /> : null}
            {copy.extensions.actions.execute}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface SchemaProperty {
  type?: string
  description?: string
}

function objectProperties(
  schema: Record<string, unknown> | undefined,
): Array<[string, SchemaProperty]> {
  if (!schema || typeof schema !== 'object') return []
  const props = (schema as { properties?: Record<string, SchemaProperty> }).properties
  if (!props) return []
  return Object.entries(props).filter(([, value]) => value !== null && typeof value === 'object')
}

function propertyLabel(key: string, prop: SchemaProperty): string {
  return typeof prop.description === 'string' && prop.description.trim() !== ''
    ? prop.description
    : key
}

function isRequired(schema: Record<string, unknown> | undefined, key: string): boolean {
  const req = (schema as { required?: string[] } | undefined)?.required
  return Array.isArray(req) && req.includes(key)
}

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

const LIFECYCLE_TEXT: Record<
  LifecycleVerb,
  { title: string; description: string; confirm: string; destructive?: boolean }
> = {
  start: {
    title: copy.extensions.lifecycle.start.title,
    description: copy.extensions.lifecycle.start.description,
    confirm: copy.extensions.lifecycle.start.confirm,
  },
  restart: {
    title: copy.extensions.lifecycle.restart.title,
    description: copy.extensions.lifecycle.restart.description,
    confirm: copy.extensions.lifecycle.restart.confirm,
  },
  stop: {
    title: copy.extensions.lifecycle.stop.title,
    description: copy.extensions.lifecycle.stop.description,
    confirm: copy.extensions.lifecycle.stop.confirm,
  },
  remove: {
    title: copy.extensions.lifecycle.remove.title,
    description: copy.extensions.lifecycle.remove.description,
    confirm: copy.extensions.lifecycle.remove.confirm,
    destructive: true,
  },
}

function lifecycleNotice(request: LifecycleRequest): string {
  if (request.verb === 'remove') return copy.extensions.lifecycleDone.remove(request.id)
  if (request.verb === 'stop') return copy.extensions.lifecycleDone.stop(request.id)
  if (request.verb === 'start') return copy.extensions.lifecycleDone.start(request.id)
  return copy.extensions.lifecycleDone.restart(request.id)
}

function LifecycleDialog({
  request,
  busy,
  onCancel,
  onConfirm,
}: {
  request: LifecycleRequest | null
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const text = request ? LIFECYCLE_TEXT[request.verb] : null
  return (
    <Dialog open={request !== null} onOpenChange={(open) => (open || busy ? undefined : onCancel())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{text?.title}</DialogTitle>
          <DialogDescription>{text?.description}</DialogDescription>
        </DialogHeader>
        {request ? (
          <p className="text-sm text-muted-foreground">
            扩展：<span className="font-mono">{request.id}</span>
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel} disabled={busy}>
            {copy.common.cancel}
          </Button>
          <Button
            variant={text?.destructive ? 'destructive' : 'default'}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? <Spinner data-icon="inline-start" /> : null}
            {text?.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <button
      type="button"
      onClick={onBack}
      className="inline-flex w-fit items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
    >
      <ArrowLeftIcon className="size-3.5" />
      {copy.extensions.detail.backToList}
    </button>
  )
}

function LoadingCard({ text }: { text: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
      <Spinner /> {text}
    </div>
  )
}

function ErrorNotice({
  title,
  explanation,
  onRetry,
  onBack,
  onDismiss,
}: {
  title: string
  explanation: ReturnType<typeof describeExtensionError>
  onRetry?: () => void
  onBack?: () => void
  onDismiss?: () => void
}) {
  return (
    <Alert variant="destructive" className="p-3">
      <TriangleAlertIcon />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="flex flex-col gap-2">
        <span className="font-medium">{explanation.summary}</span>
        <span>{explanation.hint}</span>
        <div className="flex flex-wrap gap-2">
          {onRetry ? (
            <Button size="sm" variant="outline" onClick={onRetry}>
              {copy.common.retry}
            </Button>
          ) : null}
          {onBack ? (
            <Button size="sm" variant="ghost" onClick={onBack}>
              {copy.extensions.detail.backToList}
            </Button>
          ) : null}
          {onDismiss ? (
            <Button size="sm" variant="ghost" onClick={onDismiss}>
              {copy.common.close}
            </Button>
          ) : null}
        </div>
        <TechnicalDetails detail={explanation.detail} />
      </AlertDescription>
    </Alert>
  )
}

function TechnicalDetails({ detail }: { detail: string | null }) {
  if (!detail) return null
  return (
    <details className="text-xs">
      <summary className="cursor-pointer select-none text-muted-foreground">
        {copy.extensions.detail.technicalSummary}
      </summary>
      <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border-subtle bg-muted/40 p-2 font-mono text-xs">
        {detail}
      </pre>
    </details>
  )
}

function InfoRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={mono ? 'break-all font-mono' : 'break-words'}>{value}</dd>
    </div>
  )
}

function formatInstalledAt(ts: number | null): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return copy.common.unknown
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}
