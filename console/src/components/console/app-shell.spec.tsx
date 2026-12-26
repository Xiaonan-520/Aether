import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AppShell, type NavItem } from './app-shell'
import { copy } from '@/lib/copy'
import type { Route } from '@/lib/router'
import { HomeIcon, KeyRoundIcon, PackageIcon } from 'lucide-react'

// happy-dom cancels native motion animations during cleanup; the shell only
// uses motion for the mobile slide-over, which these tests do not exercise.
vi.mock('motion/react', async () => {
  const React = await import('react')
  return {
    motion: {
      div: ({ children, ...props }: React.ComponentProps<'div'>) =>
        React.createElement('div', props, children),
      aside: ({ children, ...props }: React.ComponentProps<'aside'>) =>
        React.createElement('aside', props, children),
    },
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    MotionConfig: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  }
})

const NAV: NavItem[] = [
  { href: '#/', label: copy.app.nav.providers, icon: HomeIcon, matches: ['home', 'provider'] },
  { href: '#/extensions', label: copy.app.nav.extensions, icon: PackageIcon, matches: ['extensions', 'extension'] },
  { href: '#/keys', label: copy.app.nav.keys, icon: KeyRoundIcon, matches: ['keys'] },
]

function renderShell(
  route: Route,
  opts: { onOpenPassword?: (() => void) | null; onToggleTheme?: () => void } = {},
) {
  return render(
    <AppShell
      route={route}
      navItems={NAV}
      theme="dark"
      onToggleTheme={opts.onToggleTheme ?? (() => {})}
      userLabel="ops@aether.test"
      onSignOut={() => {}}
      onOpenPassword={'onOpenPassword' in opts ? opts.onOpenPassword! : null}
    >
      page content
    </AppShell>,
  )
}

afterEach(() => {
  cleanup()
})

describe('AppShell — sidebar navigation', () => {
  it('renders every nav item with its route', () => {
    renderShell({ name: 'home' })
    expect(screen.getByRole('link', { name: copy.app.nav.providers }).getAttribute('href')).toBe('#/')
    expect(screen.getByRole('link', { name: copy.app.nav.extensions }).getAttribute('href')).toBe('#/extensions')
    expect(screen.getByRole('link', { name: copy.app.nav.keys }).getAttribute('href')).toBe('#/keys')
  })

  it('marks the current route and no others', () => {
    renderShell({ name: 'extensions' })
    expect(screen.getByRole('link', { name: copy.app.nav.extensions }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: copy.app.nav.providers }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByRole('link', { name: copy.app.nav.keys }).getAttribute('aria-current')).toBeNull()
  })

  it('keeps provider detail pages under the providers nav item', () => {
    renderShell({ name: 'provider', id: 'workbuddycn' })
    expect(screen.getByRole('link', { name: copy.app.nav.providers }).getAttribute('aria-current')).toBe('page')
  })

  it('shows the session label and sign out control', () => {
    renderShell({ name: 'home' })
    expect(screen.getByTitle('ops@aether.test')).toBeTruthy()
    expect(screen.getByRole('button', { name: copy.app.signOut, hidden: true })).toBeTruthy()
  })

  it('renders children as the page region', () => {
    renderShell({ name: 'home' })
    expect(screen.getByText('page content')).toBeTruthy()
  })

  it('omits the password control when there is no account session', () => {
    renderShell({ name: 'home' }, { onOpenPassword: null })
    expect(screen.queryByRole('button', { name: copy.app.changePassword, hidden: true })).toBeNull()
  })

  it('shows the password control for an account session', () => {
    render(
      <AppShell
        route={{ name: 'home' }}
        navItems={NAV}
        theme="dark"
        onToggleTheme={() => {}}
        userLabel="ops@aether.test"
        onSignOut={() => {}}
        onOpenPassword={() => {}}
      >
        page content
      </AppShell>,
    )
    expect(
      screen.getByRole('button', { name: copy.app.changePassword, hidden: true }),
    ).toBeTruthy()
  })

  it('toggling the theme announces the target mode', async () => {
    const onToggleTheme = vi.fn()
    render(
      <AppShell
        route={{ name: 'home' }}
        navItems={NAV}
        theme="dark"
        onToggleTheme={onToggleTheme}
        userLabel="ops@aether.test"
        onSignOut={() => {}}
        onOpenPassword={null}
      >
        page content
      </AppShell>,
    )
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: copy.app.theme.toLight, hidden: true }))
    expect(onToggleTheme).toHaveBeenCalledTimes(1)
  })
})
