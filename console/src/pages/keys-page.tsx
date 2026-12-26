/**
 * API Keys management page. Lists issued gateway keys (redacted metadata
 * only), creates new keys and revokes existing ones.
 *
 * Security model: the full key exists ONLY in the create-dialog component
 * state while the dialog is open — it is never written to storage, never
 * logged and never placed in a URL. After the dialog closes, only the
 * keyPrefix remains visible. Backend authorization is the admin token on
 * /api/keys; the UI merely surfaces what the server already enforces.
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { Copy, KeyRound, Plus } from 'lucide-react'
import { api, ApiError, type ApiKeyView, type CreatedApiKey } from '@/lib/api'
import { useQuery } from '@/lib/use-query'
import { copy } from '@/lib/copy'
import { StatusBadge } from '@/components/console/status'
import { PageHeader } from '@/components/console/page-header'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'

function formatTime(ts: number | null): string {
  if (ts === null) return copy.time.never
  return new Date(ts).toLocaleString('zh-CN')
}

export function KeysPage() {
  const query = useQuery(() => api.listKeys(), [])
  const [createOpen, setCreateOpen] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyView | null>(null)
  const [busy, setBusy] = useState(false)

  const keys = query.data?.keys ?? []
  // expiry badges are judged against the fetch time (refreshed on every refetch),
  // so the render stays pure and the badge state is stable between refreshes
  const now = query.fetchedAt ?? 0

  const revoke = async () => {
    if (!revokeTarget) return
    setBusy(true)
    try {
      await api.revokeKey(revokeTarget.id)
      toast.success(copy.keys.revoked)
      setRevokeTarget(null)
      query.refetch()
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : copy.errors.generic)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col">
      <PageHeader
        title={copy.keys.title}
        description={copy.keys.description}
        actions={
          <>
            <Button variant="outline" size="sm" onClick={query.refetch} disabled={query.loading}>
              {query.loading ? <Spinner data-icon="inline-start" /> : null}
              {copy.common.refresh}
            </Button>
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus data-icon="inline-start" />
              {copy.keys.create}
            </Button>
          </>
        }
      />

      {query.error ? (
        <Alert variant="destructive" className="mb-5">
          <AlertTitle>{copy.keys.loadError}</AlertTitle>
          <AlertDescription className="flex items-center justify-between gap-2">
            <span>{query.error.message}</span>
            <Button size="sm" variant="outline" onClick={query.refetch}>{copy.common.retry}</Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {query.loading && keys.length === 0 ? (
        <div className="flex justify-center py-10">
          <Spinner />
        </div>
      ) : keys.length === 0 && !query.error ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <KeyRound />
            </EmptyMedia>
            <EmptyTitle>{copy.keys.emptyTitle}</EmptyTitle>
            <EmptyDescription>{copy.keys.emptyDescription}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="-mx-3">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{copy.keys.table.name}</TableHead>
                <TableHead>{copy.keys.table.prefix}</TableHead>
                <TableHead>{copy.keys.table.status}</TableHead>
                <TableHead className="hidden lg:table-cell">{copy.keys.table.createdBy}</TableHead>
                <TableHead className="hidden md:table-cell">{copy.keys.table.created}</TableHead>
                <TableHead className="hidden md:table-cell">{copy.keys.table.lastUsed}</TableHead>
                <TableHead className="hidden lg:table-cell">{copy.keys.table.expires}</TableHead>
                <TableHead className="text-right">{copy.keys.table.actions}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {keys.map((k) => (
                <KeyRow key={k.id} record={k} onRevoke={() => setRevokeTarget(k)} busy={busy} now={now} />
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <CreateKeyDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={() => query.refetch()}
      />

      <AlertDialog open={revokeTarget !== null} onOpenChange={(o) => !o && setRevokeTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{copy.keys.revokeConfirmTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              "{revokeTarget?.name}" ({revokeTarget?.keyPrefix}…) · {copy.keys.revokeConfirmBody}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{copy.common.cancel}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              disabled={busy}
              onClick={(e) => {
                e.preventDefault()
                void revoke()
              }}
            >
              {busy ? <Spinner data-icon="inline-start" /> : null}
              {copy.keys.revoke}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function KeyRow({ record, onRevoke, busy, now }: { record: ApiKeyView; onRevoke: () => void; busy: boolean; now: number }) {
  const revoked = record.revokedAt !== null
  const expired = record.expiresAt !== null && record.expiresAt <= now

  const severity = revoked
    ? ('neutral' as const)
    : expired
      ? ('warn' as const)
      : record.enabled
        ? ('ok' as const)
        : ('neutral' as const)
  const label = revoked
    ? copy.keys.status.revoked
    : expired
      ? copy.keys.status.expired
      : record.enabled
        ? copy.keys.status.active
        : copy.provider.accounts.disable

  return (
    <TableRow>
      <TableCell className="font-medium">{record.name}</TableCell>
      <TableCell className="font-mono text-xs text-muted-foreground">{record.keyPrefix}…</TableCell>
      <TableCell>
        <StatusBadge label={label} severity={severity} size="sm" />
      </TableCell>
      <TableCell className="hidden text-sm text-muted-foreground lg:table-cell">
        {record.createdBy ?? copy.app.staticToken}
      </TableCell>
      <TableCell className="nums hidden text-sm text-muted-foreground md:table-cell">{formatTime(record.createdAt)}</TableCell>
      <TableCell className="nums hidden text-sm text-muted-foreground md:table-cell">
        {record.lastUsedAt === null ? copy.time.neverUsed : formatTime(record.lastUsedAt)}
      </TableCell>
      <TableCell className="nums hidden text-sm text-muted-foreground lg:table-cell">
        {record.expiresAt === null ? copy.keys.form.expiresNever : formatTime(record.expiresAt)}
      </TableCell>
      <TableCell className="text-right">
        <Button
          size="sm"
          variant="ghost"
          className="text-destructive"
          disabled={busy || revoked}
          onClick={onRevoke}
        >
          {copy.keys.revoke}
        </Button>
      </TableCell>
    </TableRow>
  )
}

/** One-shot key reveal: the key lives in this component state only, while open. */
function CreateKeyDialog({ open, onOpenChange, onCreated }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void
}) {
  const [name, setName] = useState('')
  const [expiresInDays, setExpiresInDays] = useState('')
  const [created, setCreated] = useState<CreatedApiKey | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const close = () => {
    // drop the plaintext key the moment the dialog leaves the screen
    setCreated(null)
    setName('')
    setExpiresInDays('')
    setError(null)
    onOpenChange(false)
  }

  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      const days = Number(expiresInDays)
      const expiresAt = Number.isFinite(days) && days > 0
        ? Date.now() + days * 86_400_000
        : undefined
      const result = await api.createKey({
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      })
      setCreated(result)
      onCreated()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : copy.errors.generic)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="sm:max-w-md">
        {created ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <KeyRound className="size-4 text-success" />
                {copy.keys.created}
              </DialogTitle>
              <DialogDescription>{copy.keys.copyOnce}</DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md border bg-muted px-2.5 py-2 font-mono text-xs select-all">
                {created.key}
              </code>
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(created.key)
                    toast.success(copy.common.copied)
                  } catch {
                    toast.error(copy.errors.network)
                  }
                }}
              >
                <Copy data-icon="inline-start" />
                {copy.common.copy}
              </Button>
            </div>
            <DialogFooter>
              <Button onClick={close}>{copy.common.confirm}</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{copy.keys.createTitle}</DialogTitle>
              <DialogDescription>{copy.keys.description}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="key-name">{copy.keys.form.name}</Label>
                <Input
                  id="key-name"
                  placeholder={copy.keys.form.namePlaceholder}
                  value={name}
                  maxLength={120}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="key-expiry">{copy.keys.form.expiresIn}</Label>
                <Input
                  id="key-expiry"
                  type="number"
                  min="1"
                  placeholder="90"
                  value={expiresInDays}
                  onChange={(e) => setExpiresInDays(e.target.value)}
                />
              </div>
              {error ? <p className="text-sm text-destructive">{error}</p> : null}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={close} disabled={busy}>{copy.common.cancel}</Button>
              <Button onClick={() => void create()} disabled={busy}>
                {busy ? <Spinner data-icon="inline-start" /> : null}
                {copy.keys.create}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
