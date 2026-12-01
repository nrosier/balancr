/**
 * The single provider-neutral boundary the portfolio jobs and domain call.
 *
 * Ghostfolio is the only implementation today. Everything outside
 * `adapters/ghostfolio/` reaches the tracker through `portfolioProvider()`, so a
 * second tracker is one more branch here and not one more branch at every call site.
 */
import type { Db } from '../../db/index.ts'
import { ghostfolioProvider } from '../ghostfolio/provider.ts'
import type {
  PortfolioAccounts,
  PortfolioDetails,
  PortfolioPerformance,
  ProbeReport,
} from './types.ts'

export type PortfolioSource = 'ghostfolio' | 'wealthfolio'

export function isPortfolioSource(value: unknown): value is PortfolioSource {
  return value === 'ghostfolio' || value === 'wealthfolio'
}

export interface PortfolioProvider {
  readonly source: PortfolioSource
  fetchPortfolioDetails(db: Db, tenantId: string): Promise<PortfolioDetails>
  fetchPortfolioPerformance(
    db: Db,
    tenantId: string,
    range?: string,
    accountId?: string,
  ): Promise<PortfolioPerformance>
  fetchAccounts(db: Db, tenantId: string): Promise<PortfolioAccounts>
  /** Never throws: the report says what broke. */
  probe(db: Db, tenantId: string): Promise<ProbeReport>
  /** A failed report as one message, or null for a healthy one. */
  describeProbeFailure(report: ProbeReport): string | null
}

/** The tenant's portfolio tracker. Unconditionally Ghostfolio until storage lands. */
export function portfolioProvider(_db: Db, _tenantId: string): PortfolioProvider {
  return ghostfolioProvider
}
