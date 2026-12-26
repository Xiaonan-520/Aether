/**
 * Console shell: sidebar navigation, auth gate, routing. Data itself lives in
 * pages — this file only decides whether the console can talk to the core.
 */
import * as React from 'react'
import { MotionConfig } from 'motion/react'
import { useRoute } from '@/lib/router'
import { AuthGate, useAuth, MIN_PASSWORD_LENGTH } from '@/components/auth-gate'
import { changePassword, storeToken, ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { KeyRoundIcon, PackageIcon, ServerIcon } from 'lucide-react'
import { copy } from '@/lib/copy'
import { AppShell, type NavItem } from '@/components/console/app-shell'
import { HomePage } from './pages/home-page'
import { ProviderPage } from './pages/provider-page'
import { ExtensionsPage, ExtensionDetailPage } from './pages/extensions-page'
import { KeysPage } from './pages/keys-page'
import { RouteErrorBoundary } from './components/route-error-boundary'

const NAV_ITEMS: NavItem[] = [
  { href: '#/', label: copy.app.nav.providers, icon: ServerIcon, matches: ['home', 'provider'] },
  {
    href: '#/extensions',
    label: copy.app.nav.extensions,
    icon: PackageIcon,
    matches: ['extensions', 'extension'],
  },
  { href: '#/keys', label: copy.app.nav.keys, icon: KeyRoundIcon, matches: ['keys'] },
]

export function ConsoleApp({
  theme,
  onToggleTheme,
}: {
  theme: 'dark' | 'light'
  onToggleTheme: () => void
}) {
  return (
    <MotionConfig reducedMotion="user">
      <AuthGate>
        <ConsoleShell theme={theme} onToggleTheme={onToggleTheme} />
      </AuthGate>
    </MotionConfig>
  )
}

function ConsoleShell({
  theme,
  onToggleTheme,
}: {
  theme: 'dark' | 'light'
  onToggleTheme: () => void
}) {
  const [route, navigate] = useRoute()
  const auth = useAuth()
  const [passwordOpen, setPasswordOpen] = React.useState(false)

  const userLabel = auth?.user?.email ?? (auth?.staticToken ? copy.app.staticToken : null)

  return (
    <MotionConfig reducedMotion="user">
      <AppShell
        route={route}
        navItems={NAV_ITEMS}
        theme={theme}
        onToggleTheme={onToggleTheme}
        userLabel={userLabel}
        onSignOut={() => void auth?.signOut()}
        onOpenPassword={auth?.user ? () => setPasswordOpen(true) : null}
      >
        <RouteErrorBoundary resetKey={`${route.name}:${'id' in route ? route.id : ''}`}>
          {route.name === 'home' ? (
            <HomePage />
          ) : route.name === 'provider' ? (
            <ProviderPage id={route.id} onBack={() => navigate('#/')} />
          ) : route.name === 'extensions' ? (
            <ExtensionsPage onOpen={(id) => navigate(`#/extensions/${encodeURIComponent(id)}`)} />
          ) : route.name === 'extension' ? (
            <ExtensionDetailPage key={route.id} id={route.id} onBack={() => navigate('#/extensions')} />
          ) : route.name === 'keys' ? (
            <KeysPage />
          ) : null}
        </RouteErrorBoundary>
      </AppShell>

      <PasswordDialog
        open={passwordOpen}
        onClose={() => setPasswordOpen(false)}
        onChanged={(nextToken) => {
          // The server revoked the old session and issued a new one; keep this
          // tab signed in with it.
          storeToken(nextToken)
          setPasswordOpen(false)
        }}
      />
    </MotionConfig>
  )
}

/**
 * Change the signed-in admin's password.
 *
 * Requires the current password even though a session already exists: a
 * stolen session must not be enough to lock the real owner out. The server
 * revokes every session afterwards and returns a fresh one for this tab.
 */
function PasswordDialog({
  open,
  onClose,
  onChanged,
}: {
  open: boolean
  onClose: () => void
  onChanged: (newToken: string) => void
}) {
  const [current, setCurrent] = React.useState('')
  const [next, setNext] = React.useState('')
  const [confirm, setConfirm] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const tooShort = next.length > 0 && next.length < MIN_PASSWORD_LENGTH
  const mismatch = confirm.length > 0 && next !== confirm
  const canSubmit =
    current.length > 0 && next.length >= MIN_PASSWORD_LENGTH && next === confirm && !busy

  const reset = () => {
    setCurrent('')
    setNext('')
    setConfirm('')
    setError(null)
    setBusy(false)
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const session = await changePassword(current, next)
      reset()
      onChanged(session.token)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError(copy.password.wrongCurrent)
      } else {
        setError(err instanceof Error ? err.message : copy.password.failed)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) {
          reset()
          onClose()
        }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{copy.password.title}</DialogTitle>
          <DialogDescription>{copy.password.description}</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-3" onSubmit={submit}>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pw-current">{copy.password.current}</Label>
            <Input
              id="pw-current"
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              autoFocus
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pw-new">{copy.password.next}</Label>
            <Input
              id="pw-new"
              type="password"
              autoComplete="new-password"
              value={next}
              onChange={(e) => setNext(e.target.value)}
              aria-invalid={tooShort || undefined}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pw-confirm">{copy.password.confirm}</Label>
            <Input
              id="pw-confirm"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              aria-invalid={mismatch || undefined}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {copy.password.hint(MIN_PASSWORD_LENGTH)}
          </p>
          {tooShort ? (
            <p className="text-sm text-destructive" role="alert">
              {copy.password.tooShort(MIN_PASSWORD_LENGTH)}
            </p>
          ) : null}
          {mismatch ? (
            <p className="text-sm text-destructive" role="alert">
              {copy.password.mismatch}
            </p>
          ) : null}
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => { reset(); onClose() }} disabled={busy}>
              {copy.common.cancel}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {busy ? <Spinner data-icon="inline-start" /> : null}
              {copy.password.submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
