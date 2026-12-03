/**
 * The portfolio, probe, net-worth and backfill jobs read the per-tenant selector (#657, PR-5a).
 *
 *  - A tenant on 'none' skips: no tool call, no probe row, nothing written, no error.
 *  - A tenant on 'wealthfolio' reaches the Wealthfolio provider, and its probe row is
 *    keyed 'wealthfolio'.
 *  - Q2: a failed portfolio read skips writing the day, so the day's existing
 *    net-worth portfolio rows survive. A successful read still writes the snapshot.
 *
 * Every adapter is stubbed at its module boundary; the providers forward to the module
 * at call time, so the stubs take effect through the real selector.
 */
import { eq } from 'drizzle-orm'
import pino from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PortfolioAccounts, ProbeReport } from '../../src/adapters/portfolio/types.ts'
import { applyMigrations } from '../../src/db/apply-migrations.ts'
import { createTestDb, type Db } from '../../src/db/index.ts'
import { netWorthSnapshots, portfolioSnapshots, tenantIntegrations, upstreamProbes } from '../../src/db/schema.ts'
import { getSoleTenantId } from '../../src/db/tenant.ts'
import { importEnvIntegrationsOnce } from '../../src/db/tenant-integrations.ts'
import {
  loadAccountMap,
  setMirroredAccount,
  syncAccountMap,
  updateAccountMap,
} from '../../src/domain/aggregate/accounts.ts'
import { backfillJob } from '../../src/jobs/backfill.ts'
import { netWorthJob } from '../../src/jobs/networth.ts'
import { portfolioJob } from '../../src/jobs/portfolio.ts'
import { loadProbe, loadProbes } from '../../src/jobs/probe-state.ts'
import { probeJob } from '../../src/jobs/probe.ts'
import { noopStep } from '../fixtures/job-context.ts'
import { seedMonth } from '../fixtures/month.ts'

const log = pino({ level: 'silent' })

type Source = 'ghostfolio' | 'wealthfolio'

/** Per-source answers, and every call made, in order. */
const gave = {
  calls: [] as string[],
  accounts: { ghostfolio: { accounts: [] }, wealthfolio: { accounts: [] } } as Record<Source, PortfolioAccounts>,
  accountsError: null as Error | null,
  actualAccounts: [] as { id: string; name: string; offbudget: boolean; closed: boolean; last_reconciled: null }[],
  balances: {} as Record<string, number>,
}

const report = (at: Date): ProbeReport => ({
  status: 'ok',
  checks: [{ path: 'probe', status: 'ok', detail: 'reachable' }],
  warnings: [],
  at,
})

const details = {
  holdings: [
    { symbol: 'VWCE', name: 'All-World', currency: 'EUR', quantity: 2, marketPrice: 100, valueInBaseCurrency: 200, assetClass: 'EQUITY' },
  ],
  summary: { currentValueInBaseCurrency: 200 },
}

function reader(source: Source) {
  return {
    fetchPortfolioDetails: () => {
      gave.calls.push(`${source}:details`)
      return Promise.resolve(details)
    },
    fetchPortfolioPerformance: (_db?: unknown, _t?: string, _range?: string, accountId?: string) => {
      gave.calls.push(`${source}:performance${accountId === undefined ? '' : `:${accountId}`}`)
      return Promise.resolve({ chart: [] })
    },
    fetchAccounts: () => {
      gave.calls.push(`${source}:accounts`)
      if (gave.accountsError !== null) return Promise.reject(gave.accountsError)
      return Promise.resolve(gave.accounts[source])
    },
  }
}

vi.mock('../../src/adapters/ghostfolio/client.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/adapters/ghostfolio/client.ts')>()),
  ...reader('ghostfolio'),
}))
vi.mock('../../src/adapters/wealthfolio/read.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/adapters/wealthfolio/read.ts')>()),
  ...reader('wealthfolio'),
}))
vi.mock('../../src/adapters/ghostfolio/probe.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/adapters/ghostfolio/probe.ts')>()),
  probeGhostfolio: () => {
    gave.calls.push('ghostfolio:probe')
    return Promise.resolve(report(AT))
  },
}))
vi.mock('../../src/adapters/wealthfolio/probe.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/adapters/wealthfolio/probe.ts')>()),
  probeWealthfolio: () => {
    gave.calls.push('wealthfolio:probe')
    return Promise.resolve(report(AT))
  },
}))
vi.mock('../../src/adapters/actual/queries.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/adapters/actual/queries.ts')>()),
  fetchAccounts: () => Promise.resolve(gave.actualAccounts),
  fetchAccountBalances: (_db: Db, _t: string, ids: string[]) =>
    Promise.resolve(ids.map((accountId) => ({ accountId, balanceCents: gave.balances[accountId] ?? 0 }))),
}))

const AT = new Date('2026-03-15T02:00:00.000Z')

let db: Db
let TENANT_ID: string

beforeEach(() => {
  const ctx = createTestDb()
  applyMigrations(ctx.db as never)
  db = ctx.db
  TENANT_ID = getSoleTenantId(db)
  importEnvIntegrationsOnce(db)
  gave.calls = []
  gave.accountsError = null
  gave.actualAccounts = [{ id: 'a1', name: 'Zichtrekening', offbudget: false, closed: false, last_reconciled: null }]
  gave.balances = { a1: 100_000 }
  const account = { id: 'p1', name: 'Broker', currency: 'EUR', balance: 0, valueInBaseCurrency: 4_000 }
  gave.accounts = { ghostfolio: { accounts: [account] }, wealthfolio: { accounts: [WF_ACCOUNT_A] } }
})

/** Synthetic account A (fixtures README): value 13521.39, base cash 6275.75. */
const WF_ACCOUNT_A = {
  id: 'p1',
  name: 'Broker',
  currency: 'EUR',
  balance: 6_275.75,
  balanceInBaseCurrency: 6_275.75,
  valueInBaseCurrency: 13_521.39,
}

/** The two part rows the sync creates for a Wealthfolio account. */
const wealthfolioParts = (id = 'p1') =>
  [
    { source: 'wealthfolio', externalId: `${id}#holdings`, name: 'Broker' },
    { source: 'wealthfolio', externalId: `${id}#cash`, name: 'Broker' },
  ] as const

function choose(choice: Source | 'none'): void {
  db.update(tenantIntegrations).set({ portfolioProvider: choice }).where(eq(tenantIntegrations.tenantId, TENANT_ID)).run()
}

const ctx = () => ({ db, tenantId: TENANT_ID, now: AT, log, step: noopStep })

/** Net-worth rows for the run's date, by account external id. */
function netWorthRows(): Record<string, number> {
  const byId = new Map(loadAccountMap(db, TENANT_ID).map((row) => [row.id, row.externalId]))
  return Object.fromEntries(
    db
      .select()
      .from(netWorthSnapshots)
      .where(eq(netWorthSnapshots.tenantId, TENANT_ID))
      .all()
      .map((row) => [`${row.date}:${byId.get(row.accountMapId) ?? '?'}`, row.valueCents]),
  )
}

describe("a tenant on 'none'", () => {
  beforeEach(() => {
    choose('none')
    syncAccountMap(db, TENANT_ID, [
      { source: 'actual', externalId: 'a1', name: 'Zichtrekening' },
      { source: 'ghostfolio', externalId: 'p1', name: 'Broker' },
    ])
  })

  it('portfolio job skips with no tool call and no snapshot', async () => {
    expect(await portfolioJob.run(ctx())).toEqual({ portfolioProvider: 'none' })
    expect(gave.calls).toEqual([])
    expect(db.select().from(portfolioSnapshots).all()).toEqual([])
  })

  it('probe job skips with no tool call and no probe row', async () => {
    expect(await probeJob.run(ctx())).toEqual({ portfolioProvider: 'none' })
    expect(gave.calls).toEqual([])
    expect(db.select().from(upstreamProbes).all()).toEqual([])
  })

  it('net-worth job values Actual only, with no portfolio call', async () => {
    const detail = await netWorthJob.run(ctx())
    expect(gave.calls).toEqual([])
    expect(detail).toMatchObject({ accounts: 1, totalCents: 100_000 })
    expect(netWorthRows()).toEqual({ '2026-03-15:a1': 100_000 })
  })

  it('backfill job skips with no portfolio call', async () => {
    seedMonth(db, TENANT_ID, '2026-01')
    expect(await backfillJob.run(ctx())).toEqual({ portfolioProvider: 'none' })
    expect(gave.calls).toEqual([])
  })
})

describe("a tenant on 'wealthfolio'", () => {
  beforeEach(() => {
    choose('wealthfolio')
  })

  it('portfolio job reads Wealthfolio only', async () => {
    const detail = await portfolioJob.run(ctx())
    expect(gave.calls).toEqual(['wealthfolio:details', 'wealthfolio:performance'])
    expect(detail).toMatchObject({ date: '2026-03-15', holdings: 1, totalValueCents: 20_000 })
  })

  it("probe job stores its row under 'wealthfolio'", async () => {
    await probeJob.run(ctx())
    expect(gave.calls).toEqual(['wealthfolio:probe'])
    expect(loadProbes(db, TENANT_ID).map((row) => row.source)).toEqual(['wealthfolio'])
    expect(loadProbe(db, TENANT_ID, 'wealthfolio')?.status).toBe('ok')
  })

  it('net-worth job values the Wealthfolio part rows, not the Ghostfolio ones', async () => {
    syncAccountMap(db, TENANT_ID, [
      { source: 'actual', externalId: 'a1', name: 'Zichtrekening' },
      { source: 'ghostfolio', externalId: 'p1', name: 'Broker' },
      ...wealthfolioParts(),
    ])
    await netWorthJob.run(ctx())
    expect(gave.calls).toEqual(['wealthfolio:accounts'])
    expect(netWorthRows()).toEqual({
      '2026-03-15:a1': 100_000,
      '2026-03-15:p1#holdings': 724_564,
      '2026-03-15:p1#cash': 627_575,
    })
  })

  it('counts holdings as invested and base cash as liquid on-budget (D1)', async () => {
    syncAccountMap(db, TENANT_ID, [{ source: 'actual', externalId: 'a1', name: 'Zichtrekening' }, ...wealthfolioParts()])
    const detail = await netWorthJob.run(ctx())
    expect(detail).toEqual({
      date: '2026-03-15',
      accounts: 3,
      accountsRemoved: 0,
      excluded: 0,
      unresolvedGroups: 0,
      totalCents: 100_000 + 1_352_139,
      liquidCents: 100_000 + 627_575,
      liquidOnBudgetCents: 100_000 + 627_575,
      investedCents: 724_564,
      debtCents: 0,
    })
  })

  it('counts negative base cash as negative liquid and as debt (D3)', async () => {
    // Synthetic account B: USD balance -1089.58, base -991.52, value 245.06.
    gave.accounts.wealthfolio = {
      accounts: [
        { id: 'p1', name: 'Broker', currency: 'USD', balance: -1_089.58, balanceInBaseCurrency: -991.52, valueInBaseCurrency: 245.06 },
      ],
    }
    syncAccountMap(db, TENANT_ID, [{ source: 'actual', externalId: 'a1', name: 'Zichtrekening' }, ...wealthfolioParts()])
    const detail = await netWorthJob.run(ctx())
    expect(detail).toMatchObject({
      totalCents: 100_000 + 24_506,
      liquidCents: 100_000 - 99_152,
      investedCents: 123_658,
      debtCents: 99_152,
    })
  })

  it('skips the date and keeps stored rows when a base figure is missing', async () => {
    syncAccountMap(db, TENANT_ID, [{ source: 'actual', externalId: 'a1', name: 'Zichtrekening' }, ...wealthfolioParts()])
    await netWorthJob.run(ctx())
    const before = netWorthRows()

    gave.accounts.wealthfolio = { accounts: [{ ...WF_ACCOUNT_A, balanceInBaseCurrency: undefined }] }
    gave.balances = { a1: 90_000 }
    expect(await netWorthJob.run(ctx())).toEqual({ date: '2026-03-15', skipped: 'portfolio-read-failed' })
    expect(netWorthRows()).toEqual(before)
  })

  it('backfill job skips the net-worth backfill (D2) and still reads the value chart', async () => {
    seedMonth(db, TENANT_ID, '2026-01')
    syncAccountMap(db, TENANT_ID, [{ source: 'actual', externalId: 'a1', name: 'Zichtrekening' }, ...wealthfolioParts()])
    const detail = await backfillJob.run(ctx())
    // The portfolio total only: no per-part series request, and no Actual history read.
    expect(gave.calls).toEqual(['wealthfolio:performance'])
    expect(detail).toMatchObject({ snapshotsWritten: 0, netWorthBackfill: 'skipped-wealthfolio' })
    expect(db.select().from(netWorthSnapshots).all()).toEqual([])
  })
})

describe('a Wealthfolio account linked to its Actual twin (#657)', () => {
  /** The off-budget Actual mirror of account A, the same 13521.39. */
  const MIRROR = { id: 'a2', name: 'Broker', offbudget: true, closed: false, last_reconciled: null }

  const idOf = (externalId: string): string => {
    const row = loadAccountMap(db, TENANT_ID).find((candidate) => candidate.externalId === externalId)
    if (row === undefined) throw new Error(`no row for ${externalId}`)
    return row.id
  }
  const link = (id = 'p1') =>
    setMirroredAccount(db, TENANT_ID, idOf('a2'), [idOf(`${id}#holdings`), idOf(`${id}#cash`)], true)

  beforeEach(() => {
    choose('wealthfolio')
    gave.actualAccounts = [...gave.actualAccounts, MIRROR]
    gave.balances = { a1: 100_000, a2: 1_352_139 }
    syncAccountMap(db, TENANT_ID, [
      { source: 'actual', externalId: 'a1', name: 'Zichtrekening' },
      { source: 'actual', externalId: 'a2', name: 'Broker', offBudget: true },
      ...wealthfolioParts(),
    ])
  })

  it('double counts the money while unlinked: 2704278 beside the current account', async () => {
    expect(await netWorthJob.run(ctx())).toMatchObject({ accounts: 4, totalCents: 100_000 + 2_704_278 })
  })

  it('counts the money once when linked: 1352139, and writes no part row', async () => {
    link()
    const detail = await netWorthJob.run(ctx())
    expect(detail).toMatchObject({ accounts: 2, excluded: 2, totalCents: 100_000 + 1_352_139 })
    expect(netWorthRows()).toEqual({ '2026-03-15:a1': 100_000, '2026-03-15:a2': 1_352_139 })
  })

  it('still writes the Actual day of a fully linked tenant when the read fails', async () => {
    link()
    await netWorthJob.run(ctx())
    gave.accountsError = new Error('tracker unreachable')
    gave.balances = { a1: 90_000, a2: 1_352_000 }
    const detail = await netWorthJob.run(ctx())
    expect(detail).toMatchObject({ accounts: 2, totalCents: 90_000 + 1_352_000 })
    expect(netWorthRows()).toEqual({ '2026-03-15:a1': 90_000, '2026-03-15:a2': 1_352_000 })
  })

  it('keeps the skip when another counted Wealthfolio account is unlinked', async () => {
    gave.accounts.wealthfolio = { accounts: [WF_ACCOUNT_A, { ...WF_ACCOUNT_A, id: 'p2' }] }
    syncAccountMap(db, TENANT_ID, [
      { source: 'actual', externalId: 'a1', name: 'Zichtrekening' },
      { source: 'actual', externalId: 'a2', name: 'Broker', offBudget: true },
      ...wealthfolioParts(),
      ...wealthfolioParts('p2'),
    ])
    link()
    await netWorthJob.run(ctx())
    const before = netWorthRows()
    gave.accountsError = new Error('tracker unreachable')
    expect(await netWorthJob.run(ctx())).toEqual({ date: '2026-03-15', skipped: 'portfolio-read-failed' })
    expect(netWorthRows()).toEqual(before)
  })

  it('counts the parts when the linked Actual account is not counted (O6), and keeps the skip on failure', async () => {
    link()
    updateAccountMap(db, TENANT_ID, idOf('a2'), { includeInNetWorth: false })
    expect(await netWorthJob.run(ctx())).toMatchObject({ totalCents: 100_000 + 1_352_139 })
    expect(netWorthRows()).toEqual({
      '2026-03-15:a1': 100_000,
      '2026-03-15:p1#holdings': 724_564,
      '2026-03-15:p1#cash': 627_575,
    })
    const before = netWorthRows()
    gave.accountsError = new Error('tracker unreachable')
    expect(await netWorthJob.run(ctx())).toEqual({ date: '2026-03-15', skipped: 'portfolio-read-failed' })
    expect(netWorthRows()).toEqual(before)
  })
})

describe('a portfolio read that matches no counted row (empty match)', () => {
  it.each([
    ['ghostfolio', [{ source: 'ghostfolio', externalId: 'p1', name: 'Broker' }]],
    ['wealthfolio', wealthfolioParts()],
  ] as const)("skips the write and keeps the day's stored rows for %s", async (source, parts) => {
    choose(source)
    syncAccountMap(db, TENANT_ID, [{ source: 'actual', externalId: 'a1', name: 'Zichtrekening' }, ...parts])
    await netWorthJob.run(ctx())
    const before = netWorthRows()
    expect(Object.keys(before)).toHaveLength(source === 'ghostfolio' ? 2 : 3)

    // The tracker answers, but with an account none of the mapped rows knows.
    const stranger = { ...gave.accounts[source].accounts[0]!, id: 'p9' }
    gave.accounts[source] = { accounts: [stranger] }
    gave.balances = { a1: 90_000 }
    expect(await netWorthJob.run(ctx())).toEqual({ date: '2026-03-15', skipped: 'portfolio-read-unmatched' })
    expect(netWorthRows()).toEqual(before)
  })
})

describe('a Ghostfolio tenant with a healthy read', () => {
  it('writes the same net-worth rows and detail as before the selector', async () => {
    syncAccountMap(db, TENANT_ID, [
      { source: 'actual', externalId: 'a1', name: 'Zichtrekening' },
      { source: 'ghostfolio', externalId: 'p1', name: 'Broker' },
    ])
    const detail = await netWorthJob.run(ctx())
    expect(gave.calls).toEqual(['ghostfolio:accounts'])
    expect(detail).toEqual({
      date: '2026-03-15',
      accounts: 2,
      accountsRemoved: 0,
      excluded: 0,
      unresolvedGroups: 0,
      totalCents: 500_000,
      liquidCents: 100_000,
      liquidOnBudgetCents: 100_000,
      investedCents: 400_000,
      debtCents: 0,
    })
    expect(netWorthRows()).toEqual({ '2026-03-15:a1': 100_000, '2026-03-15:p1': 400_000 })
  })
})

describe('a failed portfolio read (Q2)', () => {
  it.each([
    {
      source: 'ghostfolio',
      parts: [{ source: 'ghostfolio', externalId: 'p1', name: 'Broker' }],
      written: { accounts: 2, accountsRemoved: 0, totalCents: 500_000 },
      rows: { '2026-03-15:a1': 100_000, '2026-03-15:p1': 400_000 },
    },
    {
      source: 'wealthfolio',
      parts: wealthfolioParts(),
      written: { accounts: 3, accountsRemoved: 0, totalCents: 100_000 + 1_352_139 },
      rows: { '2026-03-15:a1': 100_000, '2026-03-15:p1#holdings': 724_564, '2026-03-15:p1#cash': 627_575 },
    },
  ] as const)(
    "keeps the day's stored portfolio rows for $source",
    async ({ source, parts, written, rows }) => {
      choose(source)
      syncAccountMap(db, TENANT_ID, [{ source: 'actual', externalId: 'a1', name: 'Zichtrekening' }, ...parts])

      // A successful read writes every row.
      const ok = await netWorthJob.run(ctx())
      expect(ok).toMatchObject(written)
      const before = netWorthRows()
      expect(before).toEqual(rows)

      // The same day again, with the tracker down: nothing is deleted or rewritten.
      gave.accountsError = new Error('tracker unreachable')
      gave.balances = { a1: 90_000 }
      const failed = await netWorthJob.run(ctx())
      expect(failed).toEqual({ date: '2026-03-15', skipped: 'portfolio-read-failed' })
      expect(netWorthRows()).toEqual(before)
    },
  )
})
