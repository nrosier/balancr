/**
 * The single provider-neutral boundary the portfolio jobs and domain call.
 *
 * Ghostfolio and Wealthfolio are the two implementations. `selectPortfolioProvider` is
 * the per-tenant selector: it maps the tenant's stored choice to one of them, or to null
 * for `none`. The jobs and domain reach a tracker only through this file, so a
 * further tracker is one more branch here and not one more branch at every call site.
 * The legacy `portfolioProvider()` below still returns Ghostfolio until its callers migrate.
 */
import { eq } from 'drizzle-orm'
import type { Db } from '../../db/index.ts'
import { tenantIntegrations } from '../../db/schema.ts'
import { activeSourceOf } from '../../db/tenant-integrations.ts'
import { ghostfolioProvider } from '../ghostfolio/provider.ts'
import { wealthfolioProvider } from '../wealthfolio/provider.ts'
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

/**
 * The tenant's portfolio tracker, or null when the tenant has selected none (#657, PR-5a).
 *
 * Reads ONLY the tenant's `portfolio_provider` column. It never decrypts a credential
 * and never calls `resolvedIntegrations`, so a caller can ask "which tracker" without
 * touching a secret. Callers still on `portfolioProvider()` below migrate to this in a
 * later task.
 */
export function selectPortfolioProvider(db: Db, tenantId: string): PortfolioProvider | null {
  const row = db
    .select({ portfolioProvider: tenantIntegrations.portfolioProvider })
    .from(tenantIntegrations)
    .where(eq(tenantIntegrations.tenantId, tenantId))
    .all()[0]
  if (row === undefined) {
    // Same stance as `integrationsRow`: a missing row means boot did not finish.
    throw new Error('tenantIntegrations has no row for this tenant — did startup import run?')
  }
  // `activeSourceOf` throws `unknown portfolio_provider: <value>` for an out-of-range stored value.
  const source = activeSourceOf(row.portfolioProvider)
  switch (source) {
    case 'ghostfolio':
      return ghostfolioProvider
    case 'wealthfolio':
      return wealthfolioProvider
    case null:
      return null
    default: {
      const unknown: never = source
      throw new Error(`unknown portfolio_provider: ${String(unknown)}`)
    }
  }
}

/**
 * The tenant's portfolio tracker. Unconditionally Ghostfolio, whatever the tenant has
 * selected: this is the legacy entry point, kept unchanged so its callers compile and
 * behave identically until they migrate to `selectPortfolioProvider` (#657, PR-5a). Do
 * not add a branch here; remove this function once no caller remains.
 */
export function portfolioProvider(_db: Db, _tenantId: string): PortfolioProvider {
  return ghostfolioProvider
}
