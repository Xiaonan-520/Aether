/**
 * Metric strip: a row of key figures separated by hairline rules.
 *
 * Replaces the stat-card grid. Four numbers in a row are read as one line of
 * information; the same four inside four bordered boxes read as four unrelated
 * objects and add visual weight that competes with the table below.
 */
import * as React from 'react'
import { cn } from 'cn'

export interface Metric {
  label: string
  value: React.ReactNode
  /** Optional second line: explains how the number should be read. */
  hint?: React.ReactNode
  tone?: 'default' | 'warn'
}

export function MetricStrip({ metrics, className }: { metrics: Metric[]; className?: string }) {
  return (
    <dl
      className={cn(
        'grid gap-x-6 gap-y-5 border-y border-border-subtle py-5',
        // Two per row on phones, four across once there is room. Rules between
        // columns come from the padding, not from borders on each cell.
        'grid-cols-2 sm:grid-cols-4',
        className,
      )}
    >
      {metrics.map((metric, i) => (
        <div
          key={metric.label}
          className={cn(
            'flex min-w-0 flex-col gap-1',
            // Vertical rules between columns, suppressed on the first of each row.
            i > 0 && 'sm:border-l sm:border-border-subtle sm:pl-6',
            i === 1 && 'max-sm:border-l max-sm:border-border-subtle max-sm:pl-6',
          )}
        >
          <dt className="text-xs text-muted-foreground">{metric.label}</dt>
          <dd
            className={cn(
              'nums text-xl font-medium',
              metric.tone === 'warn' && 'text-warning',
            )}
          >
            {metric.value}
          </dd>
          {metric.hint ? (
            <dd className="text-2xs text-muted-foreground">{metric.hint}</dd>
          ) : null}
        </div>
      ))}
    </dl>
  )
}
