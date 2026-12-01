/**
 * Balancr-owned portfolio shapes: what the jobs and the domain read, whichever
 * tracker supplied them.
 *
 * These are deliberately the same shapes Ghostfolio's zod schemas infer today
 * (`test/unit/portfolio-provider.test.ts` pins that at the type level), so moving
 * the domain onto them changes no behaviour. Each adapter keeps its own schemas
 * for the raw payload and hands back one of these.
 *
 * Money is floating-point base-currency units at this boundary; `toCents` and
 * `toBp` are the one place it becomes integers.
 */

/**
 * Ghostfolio sends floats. One rounding at the boundary, then integers for ever.
 * Not `Math.trunc`: truncating 12.99999999 to 12 would quietly lose a cent on
 * every holding.
 */
export function toCents(amount: number): number {
  return Math.round(amount * 100)
}

/** Percentages arrive as fractions (0.0734); we store basis points. */
export function toBp(fraction: number): number {
  return Math.round(fraction * 10_000)
}

export interface PortfolioHolding {
  [key: string]: unknown
  /** Either this or `isin` identifies the position; the adapter guarantees one. */
  symbol?: string | null | undefined
  name?: string | null | undefined
  /** The instrument's own quote currency, the one `marketPrice` is in. */
  currency?: string | null | undefined
  quantity: number
  marketPrice?: number | null | undefined
  valueInBaseCurrency?: number | null | undefined
  /** Fraction of the portfolio, not a percentage. */
  allocationInPercentage?: number | null | undefined
  assetClass?: string | null | undefined
  assetSubClass?: string | null | undefined
  dataSource?: string | null | undefined
  isin?: string | null | undefined
  netPerformancePercent?: number | null | undefined
  grossPerformancePercent?: number | null | undefined
}

export interface PortfolioDetails {
  [key: string]: unknown
  holdings: PortfolioHolding[]
  summary?:
    | {
        [key: string]: unknown
        currentValueInBaseCurrency?: number | null | undefined
        totalValueInBaseCurrency?: number | null | undefined
        totalCashInBaseCurrency?: number | null | undefined
        totalInvestment?: number | null | undefined
        netPerformance?: number | null | undefined
        netPerformancePercent?: number | null | undefined
        netPerformancePercentWithCurrencyEffect?: number | null | undefined
        cash?: number | null | undefined
      }
    | undefined
}

export interface PortfolioPerformance {
  [key: string]: unknown
  chart: {
    [key: string]: unknown
    date: string
    value?: number | null | undefined
    netPerformanceInPercentage?: number | null | undefined
    netPerformanceInPercentageWithCurrencyEffect?: number | null | undefined
    totalInvestment?: number | null | undefined
  }[]
  performance?:
    | {
        [key: string]: unknown
        currentNetPerformancePercent?: number | null | undefined
        netPerformancePercentage?: number | null | undefined
      }
    | undefined
}

export interface PortfolioAccounts {
  [key: string]: unknown
  accounts: {
    [key: string]: unknown
    id: string
    name: string
    currency: string
    balance: number
    valueInBaseCurrency?: number | null | undefined
    balanceInBaseCurrency?: number | null | undefined
    /** Absent means "this tracker does not say", which is not the same as zero. */
    activitiesCount?: number | null | undefined
    isExcluded?: boolean | null | undefined
  }[]
}

export type ProbeStatus = 'ok' | 'unreachable' | 'shape-mismatch'

export interface ProbeCheck {
  readonly path: string
  readonly status: ProbeStatus
  /** Shape-level facts only — counts and field presence, never values. */
  readonly detail: string
  readonly error?: string
}

export interface ProbeReport {
  readonly status: ProbeStatus
  readonly checks: readonly ProbeCheck[]
  /** Fields we depend on that were absent or empty. Not fatal, but wrong-ish. */
  readonly warnings: readonly string[]
  readonly at: Date
}

/**
 * The error every portfolio adapter throws. `status` is the discriminator the probe
 * reads: set means the HTTP exchange failed (unreachable), absent means the payload
 * parsed badly (shape mismatch).
 */
export class PortfolioError extends Error {
  constructor(
    message: string,
    readonly path: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'PortfolioError'
  }
}
