/**
 * Wealthfolio as a `PortfolioProvider` (#657, PR-5a).
 *
 * Mirrors `../ghostfolio/provider.ts`. Every member forwards to the module function at
 * call time, never to a captured reference, so a `vi.mock` of `read.ts` or `probe.ts`
 * still takes effect. Nothing here opens a connection: the transport lives in
 * `client.ts` and nowhere else.
 */
import type { PortfolioProvider } from '../portfolio/provider.ts'
import * as probe from './probe.ts'
import * as read from './read.ts'

export const wealthfolioProvider: PortfolioProvider = {
  source: 'wealthfolio',
  fetchPortfolioDetails: (db, tenantId) => read.fetchPortfolioDetails(db, tenantId),
  fetchPortfolioPerformance: (db, tenantId, range, accountId) =>
    read.fetchPortfolioPerformance(db, tenantId, range, accountId),
  fetchAccounts: (db, tenantId) => read.fetchAccounts(db, tenantId),
  probe: (db, tenantId) => probe.probeWealthfolio(db, tenantId),
  describeProbeFailure: (report) => probe.describeWealthfolioProbeFailure(report),
}
