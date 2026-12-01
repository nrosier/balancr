/**
 * Ghostfolio as a `PortfolioProvider`.
 *
 * Every member forwards to the module function at call time, never to a captured
 * reference, so a `vi.mock` of `client.ts` or `probe.ts` still takes effect.
 */
import type { PortfolioProvider } from '../portfolio/provider.ts'
import * as client from './client.ts'
import * as probe from './probe.ts'

export const ghostfolioProvider: PortfolioProvider = {
  source: 'ghostfolio',
  fetchPortfolioDetails: (db, tenantId) => client.fetchPortfolioDetails(db, tenantId),
  fetchPortfolioPerformance: (db, tenantId, range, accountId) =>
    client.fetchPortfolioPerformance(db, tenantId, range, accountId),
  fetchAccounts: (db, tenantId) => client.fetchAccounts(db, tenantId),
  probe: (db, tenantId) => probe.probeGhostfolio(db, tenantId),
  describeProbeFailure: (report) => probe.describeProbeFailure(report),
}
