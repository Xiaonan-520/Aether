/**
 * Status primitives: one visual language for every state the console shows.
 *
 * This is the only place a status is drawn. Pages pass a severity from
 * lib/status and get the same badge, dot or label everywhere — no page builds
 * its own pill, which is how the extension list had drifted into twenty
 * hand-written variants of the same component.
 */
import type { Severity } from '@/lib/status'
import { SEVERITY_CLASS, severityDot } from '@/lib/status'
import { cn } from 'cn'

const BADGE_SIZE = {
  sm: 'h-5 px-1.5 text-2xs gap-1',
  default: 'h-6 px-2 text-xs gap-1.5',
} as const

export function StatusBadge({
  label,
  severity,
  size = 'default',
  className,
}: {
  label: string
  severity: Severity
  size?: keyof typeof BADGE_SIZE
  className?: string
}) {
  return (
    // A squared-off rectangle rather than a pill: the radius matches the rest
    // of the UI, so a status reads as a label on a control surface, not as a
    // floating chip.
    <span
      className={cn(
        'inline-flex w-fit shrink-0 items-center rounded-sm border font-medium whitespace-nowrap',
        BADGE_SIZE[size],
        SEVERITY_CLASS[severity],
        className,
      )}
    >
      <span className={cn('size-1.5 shrink-0 rounded-full', severityDot(severity))} aria-hidden />
      {label}
    </span>
  )
}

/**
 * Labelled status used where the dimension matters (「运行状态：运行中」).
 * Same colours as StatusBadge, with the dimension in the muted tier so a row of
 * three does not read as three unrelated tags.
 */
export function LabeledStatus({
  label,
  value,
  severity,
  size = 'default',
  className,
}: {
  label: string
  value: string
  severity: Severity
  size?: keyof typeof BADGE_SIZE
  className?: string
}) {
  return (
    <span
      className={cn(
        'inline-flex w-fit shrink-0 items-center rounded-sm border font-medium whitespace-nowrap',
        BADGE_SIZE[size],
        SEVERITY_CLASS[severity],
        className,
      )}
    >
      <span className="opacity-70">{label}</span>
      <span className={cn('size-1 shrink-0 rounded-full opacity-50', severityDot(severity))} aria-hidden />
      {value}
    </span>
  )
}

export function StatusDot({ severity, pulse = true }: { severity: Severity; pulse?: boolean }) {
  return (
    <span className="relative inline-flex size-2.5 items-center justify-center">
      <span className={cn('size-2 rounded-full', severityDot(severity))} aria-hidden />
      {severity === 'ok' && pulse ? (
        <span
          className="absolute size-2 animate-ping rounded-full bg-success/60 motion-reduce:animate-none"
          aria-hidden
        />
      ) : null}
    </span>
  )
}

export function DataPoint({
  label,
  children,
  className,
}: {
  label: string
  children: React.ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-0.5', className)}>
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="nums truncate text-sm font-medium">{children}</span>
    </div>
  )
}

const NOTICE_CLASS = {
  success: 'border-success/30 bg-success/8 text-success',
  warning: 'border-warning/30 bg-warning/8 text-warning',
  error: 'border-destructive/30 bg-destructive/8 text-destructive',
  info: 'border-info/30 bg-info/8 text-info',
} as const

/**
 * Inline notice for a page-level message (a success confirmation, a partial
 * read, a failed action). One component so these never diverge in padding,
 * radius or tint the way the extension page's hand-written banners had.
 */
export function Notice({
  tone = 'info',
  title,
  children,
  action,
  onDismiss,
  dismissLabel,
  className,
}: {
  tone?: keyof typeof NOTICE_CLASS
  title?: React.ReactNode
  children?: React.ReactNode
  action?: React.ReactNode
  onDismiss?: () => void
  dismissLabel?: string
  className?: string
}) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn(
        'flex flex-wrap items-start justify-between gap-x-4 gap-y-2 rounded-md border px-3 py-2 text-sm',
        NOTICE_CLASS[tone],
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        {title ? <span className="font-medium">{title}</span> : null}
        {children ? <span className="opacity-90">{children}</span> : null}
      </div>
      {action || onDismiss ? (
        <div className="flex shrink-0 items-center gap-2">
          {action}
          {onDismiss ? (
            <button
              type="button"
              onClick={onDismiss}
              className="rounded-sm px-1 text-xs underline-offset-2 hover:underline"
            >
              {dismissLabel}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
