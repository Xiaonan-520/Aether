/**
 * App shell: a fixed sidebar plus a scrolling content column.
 *
 * The sidebar carries product identity, navigation and the session controls at
 * its foot. It is the only chrome the app draws — pages own their own headers,
 * so there is no second bar competing with the page title. Below the desktop
 * breakpoint the sidebar becomes a slide-over sheet opened from the header.
 */
import * as React from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { MenuIcon, MoonIcon, SunIcon, XIcon } from 'lucide-react'
import { cn } from 'cn'
import type { Route } from '@/lib/router'
import { copy } from '@/lib/copy'
import { Button } from '@/components/ui/button'

export interface NavItem {
  /** Route target, e.g. `#/keys`. */
  href: string
  label: string
  icon: React.ComponentType<{ className?: string }>
  /** Route names this item is current for. */
  matches: Array<Route['name']>
}

function AetherMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 2.5 3.5 7.2v9.6L12 21.5l8.5-4.7V7.2L12 2.5Z" />
      <path d="M12 12.2 3.5 7.2m8.5 5 8.5-5m-8.5 5v9.3" />
    </svg>
  )
}

export function AppShell({
  route,
  navItems,
  theme,
  onToggleTheme,
  userLabel,
  onSignOut,
  onOpenPassword,
  children,
}: {
  route: Route
  navItems: NavItem[]
  theme: 'dark' | 'light'
  onToggleTheme: () => void
  userLabel: string | null
  onSignOut: () => void
  onOpenPassword: (() => void) | null
  children: React.ReactNode
}) {
  const [mobileOpen, setMobileOpen] = React.useState(false)

  // Close the slide-over whenever navigation happens: the sheet covers the
  // page it navigates to. Listening to hashchange directly keeps the setState
  // inside an event handler, not an effect body.
  React.useEffect(() => {
    const close = () => setMobileOpen(false)
    window.addEventListener('hashchange', close)
    return () => window.removeEventListener('hashchange', close)
  }, [])

  const nav = (
    <nav aria-label={copy.app.nav.main} className="flex flex-col gap-px">
      {navItems.map((item) => {
        const current = item.matches.includes(route.name)
        const Icon = item.icon
        return (
          <a
            key={item.href}
            href={item.href}
            aria-current={current ? 'page' : undefined}
            className={cn(
              // The current item is marked by a rule on the left edge plus a
              // change in text weight — not a filled pill, which would read as
              // a button.
              'group relative flex items-center gap-2.5 rounded-sm py-2 pr-2.5 pl-3 text-sm transition-colors',
              current
                ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-foreground',
            )}
          >
            <span
              aria-hidden
              className={cn(
                'absolute top-1.5 bottom-1.5 left-0 w-0.5 rounded-full transition-colors',
                current ? 'bg-sidebar-primary' : 'bg-transparent',
              )}
            />
            <Icon className="size-4 shrink-0" />
            <span className="truncate">{item.label}</span>
          </a>
        )
      })}
    </nav>
  )

  const sidebarBody = (
    <>
      <div className="flex h-14 shrink-0 items-center gap-2.5 px-4">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-sm bg-primary/12 text-primary">
          <AetherMark className="size-4" />
        </span>
        <span className="flex min-w-0 flex-col leading-none">
          <span className="truncate text-sm font-semibold">{copy.app.name}</span>
          <span className="mt-1 truncate text-2xs text-muted-foreground">{copy.app.tagline}</span>
        </span>
      </div>

      <div className="flex-1 overflow-y-auto px-2 py-2">{nav}</div>

      <div className="flex flex-col gap-2 border-t border-sidebar-border p-2">
        {userLabel ? (
          <div className="truncate px-3 py-1 text-2xs text-muted-foreground" title={userLabel}>
            {userLabel}
          </div>
        ) : null}
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? copy.app.theme.toLight : copy.app.theme.toDark}
            className="flex-1 justify-start text-muted-foreground"
          >
            {theme === 'dark' ? <MoonIcon /> : <SunIcon />}
            {copy.app.theme.label}
          </Button>
          {onOpenPassword ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={onOpenPassword}
              className="text-muted-foreground"
            >
              {copy.app.changePassword}
            </Button>
          ) : null}
        </div>
        <Button variant="outline" size="sm" onClick={onSignOut} className="w-full justify-start">
          {copy.app.signOut}
        </Button>
      </div>
    </>
  )

  return (
    <div className="flex min-h-svh">
      {/* Desktop sidebar */}
      <aside className="sticky top-0 hidden h-svh w-56 shrink-0 flex-col border-r border-sidebar-border bg-sidebar md:flex">
        {sidebarBody}
      </aside>

      {/* Mobile slide-over. Panel and scrim animate independently — one
       * container opacity would fade the panel too and read as a ghost.
       * Timing: enter ~260ms with a decelerating ease (fast start, soft
       * landing), exit faster (~180ms) with an accelerating one, so closing
       * never lags the finger. Scrim lags the panel slightly on enter and
       * leads it on exit, which keeps the two from moving in lockstep. */}
      <AnimatePresence>
        {mobileOpen ? (
          <div className="fixed inset-0 z-50 md:hidden">
            <motion.div
              className="absolute inset-0 bg-foreground/25"
              onClick={() => setMobileOpen(false)}
              aria-hidden
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18, ease: 'easeOut' }}
            />
            <motion.aside
              className="absolute inset-y-0 left-0 flex w-64 flex-col border-r border-sidebar-border bg-sidebar"
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ duration: 0.26, ease: [0.32, 0.72, 0, 1] }}
            >
              <div className="flex h-14 items-center justify-between px-4">
                <span className="text-sm font-semibold">{copy.app.name}</span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setMobileOpen(false)}
                  aria-label={copy.app.closeNav}
                >
                  <XIcon />
                </Button>
              </div>
              <div className="flex-1 overflow-y-auto px-2 py-2">
                {/* Items ease in on open with a slight stagger; the exit wipes
                 * the whole panel at once so the list never flickers apart. */}
                <motion.nav
                  aria-label={copy.app.nav.main}
                  className="flex flex-col gap-px"
                  initial="closed"
                  animate="open"
                  variants={{
                    open: { transition: { staggerChildren: 0.03, delayChildren: 0.08 } },
                  }}
                >
                  {navItems.map((item) => {
                    const current = item.matches.includes(route.name)
                    const Icon = item.icon
                    return (
                      <motion.a
                        key={item.href}
                        href={item.href}
                        aria-current={current ? 'page' : undefined}
                        className={cn(
                          // The current item is marked by a rule on the left edge plus a
                          // change in text weight — not a filled pill, which would read as
                          // a button.
                          'group relative flex items-center gap-2.5 rounded-sm py-2 pr-2.5 pl-3 text-sm transition-colors',
                          current
                            ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                            : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-foreground',
                        )}
                        variants={{
                          closed: { opacity: 0, x: -12 },
                          open: {
                            opacity: 1,
                            x: 0,
                            transition: { duration: 0.22, ease: [0.32, 0.72, 0, 1] },
                          },
                        }}
                      >
                        <span
                          aria-hidden
                          className={cn(
                            'absolute top-1.5 bottom-1.5 left-0 w-0.5 rounded-full transition-colors',
                            current ? 'bg-sidebar-primary' : 'bg-transparent',
                          )}
                        />
                        <Icon className="size-4 shrink-0" />
                        <span className="truncate">{item.label}</span>
                      </motion.a>
                    )
                  })}
                </motion.nav>
              </div>
              <div className="flex flex-col gap-2 border-t border-sidebar-border p-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onToggleTheme}
                  className="justify-start text-muted-foreground"
                >
                  {theme === 'dark' ? <MoonIcon /> : <SunIcon />}
                  {copy.app.theme.label}
                </Button>
                <Button variant="outline" size="sm" onClick={onSignOut} className="justify-start">
                  {copy.app.signOut}
                </Button>
              </div>
            </motion.aside>
          </div>
        ) : null}
      </AnimatePresence>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile header: the only bar on small screens, since the sidebar is hidden. */}
        <header className="sticky top-0 z-30 flex h-12 items-center gap-2 border-b border-border-subtle bg-background/90 px-3 backdrop-blur md:hidden">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setMobileOpen(true)}
            aria-label={copy.app.openNav}
          >
            <MenuIcon />
          </Button>
          <span className="text-sm font-semibold">{copy.app.name}</span>
        </header>

        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
          {children}
        </main>

        <footer className="mx-auto w-full max-w-6xl px-4 pb-6 text-2xs text-muted-foreground sm:px-6">
          {copy.app.console} · {copy.app.footer}
        </footer>
      </div>
    </div>
  )
}
