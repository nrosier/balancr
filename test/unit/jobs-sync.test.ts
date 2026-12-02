/**
 * `sync`'s named steps, run for real.
 *
 * `jobs-runner.test.ts` proves `ctx.step` records order, status and duration
 * against a synthetic job; this file proves the real `syncJob` actually calls
 * `step` four times, in order, and that each one lands in `job_runs.steps_json`
 * through the real `runJob` path — not the `noopStep` bypass every other job
 * test uses, because the point here is the recording itself.
 *
 * Three past, consecutive budget months are enough to reach every step: `load`
 * is always a superset of `targets` (it only trims from the *earlier* end), so
 * feeding a small fixed window through `fetchBudgetMonths`/`fetchBudgetMonth`
 * makes both equal to that window, and choosing months well before the real
 * current one keeps `targets.includes(currentMonth)` false — so the
 * committed/day-curve branches never run and need no mock. `fetchSchedules`/
 * `fetchScheduleLabels` (#662), `fetchTags`/`fetchTagMonthlyTotals` (#663), and
 * `fetchTransferCrossingData` (#719) run regardless — the first three stay
 * fresh even in a month with nothing committed to compute, and the last is
 * `recomputed`/`tagTotals`'s shared dependency — so all five are stubbed
 * rather than left to reach a real Actual client; the tag pair returns a
 * small fixture instead of empty, so the tag write-through has something to
 * assert against.
 */
import { asc, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { applyMigrations } from '../../src/db/apply-migrations.ts'
import { createTestDb, type Db } from '../../src/db/index.ts'
import {
  categoryMeta as categoryMetaTable,
  jobRuns as jobRunsTable,
  monthlyCategoryFacts as monthlyCategoryFactsTable,
  monthlyTotals as monthlyTotalsTable,
  tagMeta as tagMetaTable,
  tagMonthlyFacts as tagMonthlyFactsTable,
  tenantIntegrations,
} from '../../src/db/schema.ts'
import type { PortfolioAccounts } from '../../src/adapters/portfolio/types.ts'
import { importEnvIntegrationsOnce } from '../../src/db/tenant-integrations.ts'
import { loadAccountMap } from '../../src/domain/aggregate/accounts.ts'
import { runJob, type JobStep } from '../../src/jobs/runner.ts'
import { syncJob } from '../../src/jobs/sync.ts'
import { budgetMonth } from '../fixtures/budget.ts'
import type { BudgetMonth } from '../../src/adapters/actual/queries.ts'
import { getSoleTenantId } from '../../src/db/tenant.ts'

/** Well before any real "now": keeps `targets` from ever including the current month. */
const MONTHS = ['2020-01', '2020-02', '2020-03']

const gave = {
  months: [...MONTHS] as string[],
  byMonth: new Map(MONTHS.map((month) => [month, budgetMonth(month, [{ id: 'c1', spent: 1_000 }])])),
  /** Set by the #591/D4 test to make the compute step's last write throw. */
  failMismatches: false,
  ghostfolioAccounts: [] as PortfolioAccounts['accounts'],
  wealthfolioAccounts: [] as PortfolioAccounts['accounts'],
  portfolioCalls: [] as string[],
}

vi.mock('../../src/adapters/actual/client.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/adapters/actual/client.ts')>()),
  syncActual: () => Promise.resolve(),
}))

vi.mock('../../src/domain/aggregate/month-store.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/domain/aggregate/month-store.ts')>()
  return {
    ...original,
    persistMismatches: (...args: Parameters<typeof original.persistMismatches>) => {
      if (gave.failMismatches) throw new Error('synthetic failure for #591/D4')
      return original.persistMismatches(...args)
    },
  }
})

vi.mock('../../src/adapters/actual/queries.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/adapters/actual/queries.ts')>()),
  fetchAccounts: () => Promise.resolve([]),
  fetchBudgetMonths: () => Promise.resolve(gave.months),
  fetchBudgetMonth: (_db: Db, _tenantId: string, month: string): Promise<BudgetMonth> => {
    const found = gave.byMonth.get(month)
    if (found === undefined) throw new Error(`no fixture for ${month}`)
    return Promise.resolve(found)
  },
  fetchRecomputedSpend: () => Promise.resolve([]),
  fetchTransferCrossingData: () => Promise.resolve({ legs: [], counterpartIsOffBudget: new Map() }),
  fetchSchedules: () => Promise.resolve([]),
  fetchScheduleLabels: () => Promise.resolve(new Map()),
  fetchTags: () => Promise.resolve([{ id: 'tag1', tag: 'rental', color: null, hidden: false }]),
  fetchTagMonthlyTotals: () =>
    Promise.resolve([{ tag: 'rental', month: '2020-01', netCents: -1_000, txnCount: 1 }]),
}))

vi.mock('../../src/adapters/ghostfolio/client.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/adapters/ghostfolio/client.ts')>()),
  fetchAccounts: () => {
    gave.portfolioCalls.push('ghostfolio:accounts')
    return Promise.resolve({ accounts: gave.ghostfolioAccounts })
  },
}))

vi.mock('../../src/adapters/wealthfolio/read.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/adapters/wealthfolio/read.ts')>()),
  fetchAccounts: () => {
    gave.portfolioCalls.push('wealthfolio:accounts')
    return Promise.resolve({ accounts: gave.wealthfolioAccounts })
  },
}))

let db: Db
let TENANT_ID: string

beforeEach(() => {
  const ctx = createTestDb()
  applyMigrations(ctx.db as never)
  db = ctx.db
  TENANT_ID = getSoleTenantId(db)
  // The selector reads this row; the test env's Ghostfolio credentials make it 'ghostfolio'.
  importEnvIntegrationsOnce(db)
  gave.months = [...MONTHS]
  gave.failMismatches = false
  gave.ghostfolioAccounts = []
  gave.wealthfolioAccounts = []
  gave.portfolioCalls = []
})

function choose(choice: 'ghostfolio' | 'wealthfolio' | 'none'): void {
  db.update(tenantIntegrations)
    .set({ portfolioProvider: choice })
    .where(eq(tenantIntegrations.tenantId, TENANT_ID))
    .run()
}

/** `account_map` rows as `[source, externalId, kind]`, sorted. */
const mapped = (): [string, string, string][] =>
  loadAccountMap(db, TENANT_ID)
    .map((row): [string, string, string] => [row.source, row.externalId, row.kind])
    .sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`))

const steps = (): JobStep[] => {
  const row = db
    .select({ stepsJson: jobRunsTable.stepsJson })
    .from(jobRunsTable)
    .where(eq(jobRunsTable.jobName, 'sync'))
    .orderBy(asc(jobRunsTable.startedAt))
    .all()[0]
  if (row === undefined) throw new Error('no job_runs row for sync')
  return JSON.parse(row.stepsJson) as JobStep[]
}

describe('a real sync run', () => {
  it('records connect, fetch, compute and accounts, in order, all ok', async () => {
    await runJob(db, syncJob, TENANT_ID)

    expect(steps().map((step) => step.name)).toEqual(['connect', 'fetch', 'compute', 'accounts'])
    expect(steps().every((step) => step.status === 'ok')).toBe(true)
  })

  it('keeps tag_meta and tag_monthly_facts fresh alongside everything else (#663)', async () => {
    await runJob(db, syncJob, TENANT_ID)

    expect(db.select().from(tagMetaTable).where(eq(tagMetaTable.tenantId, TENANT_ID)).all()).toMatchObject([
      { tagId: 'tag1', tag: 'rental', color: null, hidden: false },
    ])
    expect(
      db.select().from(tagMonthlyFactsTable).where(eq(tagMonthlyFactsTable.tenantId, TENANT_ID)).all(),
    ).toMatchObject([{ tagId: 'tag1', month: '2020-01', netCents: -1_000, txnCount: 1 }])
  })

  it('maps a Wealthfolio account as a holdings row and a cash row (#657)', async () => {
    choose('wealthfolio')
    gave.wealthfolioAccounts = [
      { id: 'w1', name: 'Broker', currency: 'EUR', balance: 10, balanceInBaseCurrency: 10, valueInBaseCurrency: 50 },
    ]

    await runJob(db, syncJob, TENANT_ID)

    expect(gave.portfolioCalls).toEqual(['wealthfolio:accounts'])
    expect(mapped()).toEqual([
      ['wealthfolio', 'w1#cash', 'cash'],
      ['wealthfolio', 'w1#holdings', 'investment'],
    ])
    expect(loadAccountMap(db, TENANT_ID).map((row) => row.name)).toEqual(['Broker', 'Broker'])
  })

  it("leaves a Ghostfolio tenant's sightings as they were: one row per account", async () => {
    gave.ghostfolioAccounts = [
      { id: 'g1', name: 'Bolero', currency: 'EUR', balance: 10, balanceInBaseCurrency: 10, valueInBaseCurrency: 50, activitiesCount: 3 },
      { id: 'g2', name: 'Savings', currency: 'EUR', balance: 20, balanceInBaseCurrency: 20, valueInBaseCurrency: 20, activitiesCount: 0 },
    ]

    await runJob(db, syncJob, TENANT_ID)

    expect(gave.portfolioCalls).toEqual(['ghostfolio:accounts'])
    expect(mapped()).toEqual([
      ['ghostfolio', 'g1', 'investment'],
      ['ghostfolio', 'g2', 'cash'],
    ])
  })

  it('rolls back facts, category meta, and month totals together when the compute step fails partway (#591/D4)', async () => {
    gave.failMismatches = true

    const result = await runJob(db, syncJob, TENANT_ID)

    expect(result.status).toBe('error')
    // Every write `compute` made before the throw — categories, facts, and month
    // totals, each previously its own committed transaction — must be gone too.
    // Before #591/D4 these three would each have already committed on their own,
    // independently of the one write that failed.
    expect(
      db.select().from(categoryMetaTable).where(eq(categoryMetaTable.tenantId, TENANT_ID)).all(),
    ).toEqual([])
    expect(
      db
        .select()
        .from(monthlyCategoryFactsTable)
        .where(eq(monthlyCategoryFactsTable.tenantId, TENANT_ID))
        .all(),
    ).toEqual([])
    expect(
      db.select().from(monthlyTotalsTable).where(eq(monthlyTotalsTable.tenantId, TENANT_ID)).all(),
    ).toEqual([])
  })
})
