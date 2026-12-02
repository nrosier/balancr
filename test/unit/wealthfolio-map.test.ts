/**
 * Wealthfolio answers mapped to Balancr's normalised shapes (#657, PR-4B).
 *
 * Every fixture is a synthetic capture under `test/fixtures/wealthfolio/`, named in the test
 * that uses it. Where a fixture cannot express a case, the test builds its input in code and
 * says so. No network: the mapper is pure, and this file never stubs or calls `fetch`.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ghostfolioKind } from '../../src/domain/aggregate/classify.ts'
import { reportedTwrBp } from '../../src/domain/portfolio/metrics.ts'
import { toHoldingSnapshots } from '../../src/domain/portfolio/snapshot.ts'
import { toCents } from '../../src/adapters/portfolio/types.ts'
import { centsToAmount, toCentsStrict } from '../../src/adapters/wealthfolio/classes.ts'
import { HOLDINGS_CAP } from '../../src/adapters/wealthfolio/client.ts'
import * as map from '../../src/adapters/wealthfolio/map.ts'
import {
  WealthfolioError,
  accountsResultSchema,
  assetResultSchema,
  cashBalancesResultSchema,
  holdingsResultSchema,
  performanceResultSchema,
  taxonomyAssignmentsResultSchema,
  valuationHistoryResultSchema,
  type WealthfolioAccounts,
  type WealthfolioAsset,
  type WealthfolioCashBalances,
  type WealthfolioHoldings,
  type WealthfolioTaxonomyAssignments,
  type WealthfolioValuationHistory,
} from '../../src/adapters/wealthfolio/types.ts'

const FIXTURES = 'test/fixtures/wealthfolio'
const SECURITIES_ID = '00000000-0000-4000-8000-000000000123'
const CASH_ID = '00000000-0000-4000-8000-000000000124'

/** The `structuredContent` of a fixture, parsed through the schema it is meant for. */
function payload<T>(name: string, schema: z.ZodType<T>): T {
  return schema.parse(rawPayload(name))
}

/** A fixture's payload as-is, for tests that edit one field of it. */
function rawPayload(name: string): Record<string, unknown> {
  const body = JSON.parse(readFileSync(`${FIXTURES}/${name}.json`, 'utf8')).response.body
  return (body.result.structuredContent ?? JSON.parse(body.result.content[0].text)) as Record<string, unknown>
}

function taxonomyFixture(name: string): WealthfolioTaxonomyAssignments {
  return payload(`mcp-tools-call-get_asset_taxonomy_assignments-${name}`, taxonomyAssignmentsResultSchema)
}

// ---------------------------------------------------------------------------
//  Builders for synthetic inputs
// ---------------------------------------------------------------------------

const acc = (id: string, name: string, accountType: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  accountType,
  currency: 'EUR',
  isActive: true,
  isArchived: false,
  trackingMode: 'TRANSACTIONS',
  ...extra,
})

const accounts = (list: unknown[]): WealthfolioAccounts => accountsResultSchema.parse({ accounts: list })

const holdingRow = (fields: Record<string, unknown>) => ({
  quantity: 1,
  localCurrency: 'EUR',
  currency: 'EUR',
  price: 10,
  marketValueBase: 10,
  ...fields,
})

const holdings = (
  rows: unknown[],
  totalValue: number | null,
  extra: Record<string, unknown> = {},
): WealthfolioHoldings => holdingsResultSchema.parse({ holdings: rows, totalValue, currency: 'EUR', ...extra })

const assetOf = (assetId: string, symbol: string, isin?: string | null): WealthfolioAsset =>
  assetResultSchema.parse({ asset: { assetId, symbol, ...(isin === undefined ? {} : { isin }) } })

function taxonomyOf(assetId: string, rows: [string, number][]): WealthfolioTaxonomyAssignments {
  return taxonomyAssignmentsResultSchema.parse({
    resolvedAsset: { assetId, symbol: 'SYN' },
    assignments: rows.map(([categoryId, weightBasisPoints]) => ({
      taxonomyId: 'asset_classes',
      categoryId,
      weightBasisPoints,
    })),
  })
}

const noCash = (): WealthfolioCashBalances =>
  cashBalancesResultSchema.parse({ accounts: [], grandTotalBase: 0, baseCurrency: 'EUR' })

/** Asset and EQUITY taxonomy for every row of the answers, for tests where the class is not the point. */
function supportFor(answers: WealthfolioHoldings[]): {
  assets: Map<string, WealthfolioAsset>
  assignments: Map<string, WealthfolioTaxonomyAssignments>
} {
  const assets = new Map<string, WealthfolioAsset>()
  const assignments = new Map<string, WealthfolioTaxonomyAssignments>()
  for (const answer of answers) {
    for (const row of answer.holdings) {
      const id = row.assetId as string
      const symbol = (row.symbol ?? id) as string
      assets.set(id, assetOf(id, symbol, symbol))
      assignments.set(id, taxonomyOf(id, [['EQUITY', 10_000]]))
    }
  }
  return { assets, assignments }
}

/** The shared scenario: a securities account holding every class, and a cash account. */
function allClassesScenario(): {
  accounts: WealthfolioAccounts
  cash: WealthfolioCashBalances
  securities: WealthfolioHoldings
  cashOnly: WealthfolioHoldings
  assets: Map<string, WealthfolioAsset>
  assignments: Map<string, WealthfolioTaxonomyAssignments>
} {
  const securities = payload('mcp-tools-call-get_holdings-all-classes', holdingsResultSchema)
  const cash = payload('mcp-tools-call-get_cash_balances-all-accounts-clean', cashBalancesResultSchema)

  // One taxonomy per asset. ZZ077 is the multi-class fixture. ZZ051 (USD) has no taxonomy
  // fixture of its own, so its EQUITY class is built in code.
  const assignments = new Map<string, WealthfolioTaxonomyAssignments>([
    ['00000000-0000-4000-8000-000000000115', taxonomyFixture('equity')],
    ['00000000-0000-4000-8000-000000000106', taxonomyFixture('fixed_income')],
    ['00000000-0000-4000-8000-000000000118', taxonomyFixture('multi-class')],
    ['00000000-0000-4000-8000-000000000109', taxonomyFixture('commodities')],
    ['00000000-0000-4000-8000-000000000103', taxonomyFixture('alternatives')],
    ['00000000-0000-4000-8000-000000000122', taxonomyFixture('unclassified')],
    ['00000000-0000-4000-8000-000000000112', taxonomyFixture('digital_assets')],
    ['00000000-0000-4000-8000-000000000126', taxonomyOf('00000000-0000-4000-8000-000000000126', [['EQUITY', 10_000]])],
  ])
  const assets = new Map<string, WealthfolioAsset>()
  for (const row of securities.holdings) {
    const id = row.assetId as string
    const symbol = row.symbol as string
    // ZZ069 has no ISIN, so its row is keyed on the symbol.
    assets.set(id, assetOf(id, symbol, symbol === 'ZZ00000000069' ? null : symbol))
  }
  return {
    accounts: accounts([
      acc(SECURITIES_ID, 'Synthetic Brokerage', 'SECURITIES'),
      acc(CASH_ID, 'Synthetic Cash Account', 'CASH'),
    ]),
    cash,
    securities,
    cashOnly: holdings([], 0, { accountScope: CASH_ID }),
    assets,
    assignments,
  }
}

function scenarioInput(
  scenario: ReturnType<typeof allClassesScenario>,
  overrides: Partial<{
    securities: WealthfolioHoldings
    cash: WealthfolioCashBalances
    accounts: WealthfolioAccounts
    baseCurrency: string
  }> = {},
): map.PortfolioInput {
  return {
    baseCurrency: overrides.baseCurrency ?? 'EUR',
    accounts: overrides.accounts ?? scenario.accounts,
    cash: overrides.cash ?? scenario.cash,
    holdings: new Map([
      [SECURITIES_ID, overrides.securities ?? scenario.securities],
      [CASH_ID, scenario.cashOnly],
    ]),
    assets: scenario.assets,
    assignments: scenario.assignments,
  }
}

/** The error a refusal must be: a `shape` WealthfolioError whose message names the field. */
function expectShapeError(fn: () => unknown, fragment: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught, `expected a throw containing "${fragment}"`).toBeInstanceOf(WealthfolioError)
  expect((caught as WealthfolioError).kind).toBe('shape')
  expect((caught as Error).message).toContain(fragment)
}

/** The input for one securities account whose holdings are `answer`, with no cash. */
function oneAccount(answer: WealthfolioHoldings, accountId = SECURITIES_ID): map.PortfolioInput {
  const support = supportFor([answer])
  return {
    baseCurrency: 'EUR',
    accounts: accounts([acc(accountId, 'Synthetic', 'SECURITIES')]),
    cash: noCash(),
    holdings: new Map([[accountId, answer]]),
    assets: support.assets,
    assignments: support.assignments,
  }
}

// ---------------------------------------------------------------------------
//  Holdings: currency, classes, splits
// ---------------------------------------------------------------------------

describe('holding currency and classes (mcp-tools-call-get_holdings-all-classes)', () => {
  it('takes the quote currency from localCurrency, not the base-currency row field', () => {
    const { details } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    // ZZ051 is USD in `localCurrency` and EUR in `currency` (the base). Its row is USD.
    const usd = details.holdings.find((row) => row.symbol === 'ZZ00000000051')
    expect(usd?.currency).toBe('USD')
    expect(usd?.valueInBaseCurrency).toBe(55.22)
    expect(usd?.marketPrice).toBe(20)
  })

  it('maps the class table through the mapper: EQUITY, FIXED_INCOME, COMMODITY, and null for the rest', () => {
    const { details } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    const classOf = (symbol: string) => details.holdings.find((row) => row.symbol === symbol)?.assetClass
    expect(classOf('ZZ00000000010')).toBe('EQUITY')
    expect(classOf('ZZ00000000028')).toBe('FIXED_INCOME')
    expect(classOf('ZZ00000000036')).toBe('COMMODITY')
    expect(classOf('ZZCOIN001')).toBeNull()
  })

  it('gives a null class and a warning naming ALTERNATIVES and DIGITAL_ASSETS (D3)', () => {
    const { details, warnings } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    expect(details.holdings.find((row) => row.symbol === 'ZZ00000000044')?.assetClass).toBeNull()
    expect(warnings.some((w) => w.includes('"ALTERNATIVES"'))).toBe(true)
    expect(warnings.some((w) => w.includes('"DIGITAL_ASSETS"'))).toBe(true)
  })

  it('an unclassified holding (mcp-tools-call-get_asset_taxonomy_assignments-unclassified) keeps its value under a null class', () => {
    const { details, warnings } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    const row = details.holdings.find((r) => r.symbol === 'ZZ00000000069')
    expect(row?.assetClass).toBeNull()
    expect(row?.valueInBaseCurrency).toBe(100)
    expect(warnings.some((w) => w.includes('unclassified'))).toBe(true)
  })

  it('omits allocationInPercentage and assetSubClass on every row', () => {
    const { details } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    for (const row of details.holdings) {
      expect(row.assetSubClass).toBeUndefined()
      expect(row.allocationInPercentage).toBeUndefined()
    }
  })
})

describe('split rows (D1) on the multi-class fixture (mcp-tools-call-get_asset_taxonomy_assignments-multi-class)', () => {
  it('splits ZZ077 into an EQUITY dominant row and a FIXED_INCOME #-suffixed row that sum to the holding', () => {
    const { details } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    const dominant = details.holdings.find((row) => row.symbol === 'ZZ00000000077')
    const other = details.holdings.find((row) => row.symbol === 'ZZ00000000077#FIXED_INCOME')
    expect(dominant).toMatchObject({ assetClass: 'EQUITY', isin: 'ZZ00000000077', quantity: 10, valueInBaseCurrency: 180 })
    expect(other).toMatchObject({ assetClass: 'FIXED_INCOME', quantity: 0, marketPrice: 30, valueInBaseCurrency: 120 })
    expect(other?.isin).toBeUndefined()
    expect(other?.name).toBeNull()
    expect(dominant!.valueInBaseCurrency! + other!.valueInBaseCurrency!).toBe(300)
  })

  it('the split rows survive toHoldingSnapshots as distinct instruments with the same total', () => {
    const { details } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    const snapshots = toHoldingSnapshots('2026-12-01', details, 'EUR')
    const instruments = snapshots.map((row) => row.instrument)
    expect(new Set(instruments).size).toBe(instruments.length)
    expect(instruments).toContain('ZZ00000000077')
    expect(instruments).toContain('ZZ00000000077#FIXED_INCOME')
    const before = details.holdings.reduce((sum, row) => sum + toCentsStrict(row.valueInBaseCurrency ?? Number.NaN), 0)
    const after = snapshots.reduce((sum, row) => sum + row.valueCents, 0)
    expect(after).toBe(before)
  })

  it('property: 200 seeded random splits each sum exactly to the holding, with one ISIN row', () => {
    const random = mulberry32(0x657)
    const categories = ['EQUITY', 'FIXED_INCOME', 'REAL_ESTATE', 'COMMODITIES', 'CASH', 'ALTERNATIVES']
    for (let trial = 0; trial < 200; trial++) {
      const totalCents = 1 + Math.floor(random() * 100_000_000)
      const partCount = 1 + Math.floor(random() * 4)
      const cuts = new Set<number>()
      while (cuts.size < partCount - 1) cuts.add(1 + Math.floor(random() * 9999))
      const edges = [0, ...[...cuts].sort((a, b) => a - b), 10_000]
      const pool = [...categories].sort(() => random() - 0.5)
      const rows: [string, number][] = edges
        .slice(0, -1)
        .map((start, i) => [pool[i]!, edges[i + 1]! - start])

      const answer = holdings(
        [holdingRow({ assetId: 'syn-a', symbol: 'SYN', marketValueBase: totalCents / 100, price: 1, quantity: 1 })],
        totalCents / 100,
        { accountScope: SECURITIES_ID },
      )
      const { details } = map.mapPortfolioDetails({
        baseCurrency: 'EUR',
        accounts: accounts([acc(SECURITIES_ID, 'Synthetic', 'SECURITIES')]),
        cash: noCash(),
        holdings: new Map([[SECURITIES_ID, answer]]),
        assets: new Map([['syn-a', assetOf('syn-a', 'SYN', 'SYN00000000001')]]),
        assignments: new Map([['syn-a', taxonomyOf('syn-a', rows)]]),
      })
      const sum = details.holdings.reduce((s, row) => s + toCentsStrict(row.valueInBaseCurrency ?? Number.NaN), 0)
      expect(sum, `trial ${trial}`).toBe(totalCents)
      expect(details.holdings.filter((row) => row.isin !== undefined), `trial ${trial}`).toHaveLength(1)
    }
  })

  it('refuses two split rows that would share a key, rather than merging them', () => {
    // COMMODITIES maps to the class COMMODITY, and the raw category COMMODITY has no class, so
    // both non-dominant parts would be keyed `<symbol>#COMMODITY`. The mapper throws.
    const answer = holdings(
      [holdingRow({ assetId: 'k1', symbol: 'K', marketValueBase: 100, price: 1, quantity: 100 })],
      100,
    )
    const assignments = new Map([
      ['k1', taxonomyOf('k1', [['EQUITY', 5000], ['COMMODITIES', 2500], ['COMMODITY', 2500]])],
    ])
    expectShapeError(
      () => map.mapPortfolioDetails({ ...oneAccount(answer), assignments }),
      'same key',
    )
  })
})

describe('cross-check against get_asset_allocation-class (mcp-tools-call-get_asset_allocation-class)', () => {
  it('the mapped class totals agree with the allocation fixture, to the cent', () => {
    const { details } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    const byClass = (cls: string | null): number =>
      details.holdings
        .filter((row) => row.assetClass === cls)
        .reduce((s, row) => s + toCentsStrict(row.valueInBaseCurrency ?? Number.NaN), 0)

    const allocation = payload(
      'mcp-tools-call-get_asset_allocation-class',
      z.object({ allocations: z.array(z.object({ categoryId: z.string(), value: z.number() }).loose()), totalValue: z.number() }).loose(),
    )
    const expected = Object.fromEntries(allocation.allocations.map((a) => [a.categoryId, a.value]))
    const within = (cents: number, value: number): boolean => Math.abs(cents / 100 - value) <= 0.01

    expect(within(byClass('EQUITY'), expected['EQUITY']!)).toBe(true) // 245.218
    expect(within(byClass('FIXED_INCOME'), expected['FIXED_INCOME']!)).toBe(true) // 1120
    expect(within(byClass('COMMODITY'), expected['COMMODITIES']!)).toBe(true) // 400
    expect(within(byClass('LIQUIDITY'), expected['CASH']!)).toBe(true) // 4134.782
    // ALTERNATIVES 300 + DIGITAL_ASSETS 200 + __UNKNOWN__ 100 have no Balancr class: 600.
    expect(byClass(null)).toBe(60_000)
    expect(expected['ALTERNATIVES']! + expected['DIGITAL_ASSETS']! + expected['__UNKNOWN__']!).toBe(600)
    const total = details.holdings.reduce((s, row) => s + toCentsStrict(row.valueInBaseCurrency ?? Number.NaN), 0)
    expect(within(total, allocation.totalValue)).toBe(true) // 6500
    expect(total).toBe(650_000)
  })
})

// ---------------------------------------------------------------------------
//  Reconciliation and the holdings cap
// ---------------------------------------------------------------------------

describe('reconciliation and the holdings cap (mcp-tools-call-get_holdings-over-100)', () => {
  const fullAnswer = () => payload('mcp-tools-call-get_holdings-over-100', holdingsResultSchema)

  it('passes 99 rows, even though the fixture flags truncated', () => {
    const rows = fullAnswer().holdings.slice(0, 99)
    const totalCents = rows.reduce((s, row) => s + toCentsStrict(row.marketValueBase as number), 0)
    const answer = holdings(rows, totalCents / 100, { accountScope: SECURITIES_ID, truncated: true, originalCount: 109 })
    expect(map.mapPortfolioDetails(oneAccount(answer)).details.holdings).toHaveLength(99)
  })

  it('throws on 100 rows, the cap, and never truncates', () => {
    const full = fullAnswer()
    expect(full.holdings).toHaveLength(HOLDINGS_CAP)
    const answer = holdings(full.holdings, full.totalValue ?? 0, { accountScope: SECURITIES_ID })
    expectShapeError(() => map.mapPortfolioDetails(oneAccount(answer)), 'may be incomplete')
  })

  it('a dropped row throws: the all-classes account without its unclassified holding', () => {
    const full = payload('mcp-tools-call-get_holdings-all-classes', holdingsResultSchema)
    const dropped = full.holdings.filter((row) => row.symbol !== 'ZZ00000000069')
    const scenario = allClassesScenario()
    expectShapeError(
      () =>
        map.mapPortfolioDetails(
          scenarioInput(scenario, { securities: holdings(dropped, full.totalValue ?? null, { accountScope: SECURITIES_ID }) }),
        ),
      'do not add up',
    )
  })

  it('accepts a row total within ceil(n/2) cents and refuses one outside it', () => {
    const rows = [
      holdingRow({ assetId: 'r1', symbol: 'R1', marketValueBase: 10, price: 1 }),
      holdingRow({ assetId: 'r2', symbol: 'R2', marketValueBase: 20, price: 1 }),
    ]
    const build = (total: number) => map.mapPortfolioDetails(oneAccount(holdings(rows, total, { accountScope: SECURITIES_ID })))
    // Two rows: the tolerance is ceil(2 / 2) = 1 cent.
    expect(() => build(30.01)).not.toThrow()
    expect(() => build(30.02)).toThrow(/do not add up/)
  })

  it('refuses an answer for a different scope after its rows are read', () => {
    const rows = fullAnswer().holdings.slice(0, 99)
    const total = rows.reduce((s, row) => s + toCentsStrict(row.marketValueBase as number), 0)
    expectShapeError(
      () => map.mapPortfolioDetails(oneAccount(holdings(rows, total / 100, { accountScope: 'all' }))),
      'different account',
    )
  })

  // Finding 2: a missing or null accountScope is not evidence that the answer is for this account.
  it('refuses a holdings answer whose accountScope is absent', () => {
    const answer = holdings([holdingRow({ assetId: 'ns1', symbol: 'NS1', marketValueBase: 10, price: 10, quantity: 1 })], 10)
    expect(answer.accountScope).toBeUndefined()
    expectShapeError(() => map.mapPortfolioDetails(oneAccount(answer)), 'get_holdings answered for a different account')
  })

  it('refuses a holdings answer whose accountScope is null', () => {
    const answer = holdings([holdingRow({ assetId: 'ns2', symbol: 'NS2', marketValueBase: 10, price: 10, quantity: 1 })], 10, {
      accountScope: null,
    })
    expectShapeError(() => map.mapPortfolioDetails(oneAccount(answer)), 'get_holdings answered for a different account')
  })

  // Finding 4: two distinct assets that produce the same instrument key must not merge.
  it('refuses two distinct assets that share a symbol and have no ISIN', () => {
    const answer = holdings(
      [
        holdingRow({ assetId: 'dup-a', symbol: 'SHARED', marketValueBase: 10, price: 10, quantity: 1 }),
        holdingRow({ assetId: 'dup-b', symbol: 'SHARED', marketValueBase: 20, price: 20, quantity: 1 }),
      ],
      30,
      { accountScope: SECURITIES_ID },
    )
    const support = {
      assets: new Map([
        ['dup-a', assetOf('dup-a', 'SHARED', null)],
        ['dup-b', assetOf('dup-b', 'SHARED', null)],
      ]),
      assignments: new Map([
        ['dup-a', taxonomyOf('dup-a', [['EQUITY', 10_000]])],
        ['dup-b', taxonomyOf('dup-b', [['EQUITY', 10_000]])],
      ]),
    }
    expectShapeError(
      () => map.mapPortfolioDetails({ ...oneAccount(answer), ...support }),
      'get_holdings: two distinct assets without an ISIN share a symbol',
    )
  })

  // Two assets that share an ISIN are one instrument: toHoldingSnapshots merges them on purpose.
  it('allows two assets that share an ISIN under different symbols (a cross-listing)', () => {
    const answer = holdings(
      [
        holdingRow({ assetId: 'xl-a', symbol: 'FUNDA', marketValueBase: 10, price: 10, quantity: 1 }),
        holdingRow({ assetId: 'xl-b', symbol: 'FUNDB', marketValueBase: 20, price: 20, quantity: 1 }),
      ],
      30,
      { accountScope: SECURITIES_ID },
    )
    const support = {
      assets: new Map([
        ['xl-a', assetOf('xl-a', 'FUNDA', 'IE00B0000001')],
        ['xl-b', assetOf('xl-b', 'FUNDB', 'IE00B0000001')],
      ]),
      assignments: new Map([
        ['xl-a', taxonomyOf('xl-a', [['EQUITY', 10_000]])],
        ['xl-b', taxonomyOf('xl-b', [['EQUITY', 10_000]])],
      ]),
    }
    const { details } = map.mapPortfolioDetails({ ...oneAccount(answer), ...support })
    expect(details.holdings).toHaveLength(2)
    const snaps = toHoldingSnapshots('2026-12-01', details, 'EUR')
    expect(snaps).toHaveLength(1)
    expect(snaps[0]!.valueCents).toBe(3000)
  })

  // Item 3: one ISIN under two different classes would merge in the snapshot and keep the first
  // row's class, moving value between allocation classes. Refused.
  it('refuses two assets that share an ISIN but carry different classes (EQUITY vs FIXED_INCOME)', () => {
    const answer = holdings(
      [
        holdingRow({ assetId: 'cc-a', symbol: 'CCA', marketValueBase: 10, price: 10, quantity: 1 }),
        holdingRow({ assetId: 'cc-b', symbol: 'CCB', marketValueBase: 20, price: 20, quantity: 1 }),
      ],
      30,
      { accountScope: SECURITIES_ID },
    )
    const support = {
      assets: new Map([
        ['cc-a', assetOf('cc-a', 'CCA', 'IE00B0000002')],
        ['cc-b', assetOf('cc-b', 'CCB', 'IE00B0000002')],
      ]),
      assignments: new Map([
        ['cc-a', taxonomyOf('cc-a', [['EQUITY', 10_000]])],
        ['cc-b', taxonomyOf('cc-b', [['FIXED_INCOME', 10_000]])],
      ]),
    }
    expectShapeError(
      () => map.mapPortfolioDetails({ ...oneAccount(answer), ...support }),
      'share an ISIN but differ in asset class',
    )
  })

  // Item 4: an ISIN-less row whose symbol equals another asset's ISIN would merge with it.
  it('refuses an ISIN-less row whose symbol equals another asset\'s ISIN', () => {
    const answer = holdings(
      [
        holdingRow({ assetId: 'ik-a', symbol: 'FUNDA', marketValueBase: 10, price: 10, quantity: 1 }),
        holdingRow({ assetId: 'ik-b', symbol: 'IE00B0000003', marketValueBase: 20, price: 20, quantity: 1 }),
      ],
      30,
      { accountScope: SECURITIES_ID },
    )
    const support = {
      assets: new Map([
        ['ik-a', assetOf('ik-a', 'FUNDA', 'IE00B0000003')],
        ['ik-b', assetOf('ik-b', 'IE00B0000003', null)],
      ]),
      assignments: new Map([
        ['ik-a', taxonomyOf('ik-a', [['EQUITY', 10_000]])],
        ['ik-b', taxonomyOf('ik-b', [['EQUITY', 10_000]])],
      ]),
    }
    expectShapeError(
      () => map.mapPortfolioDetails({ ...oneAccount(answer), ...support }),
      'produce the same instrument key',
    )
  })

  // Finding 6: the reconciliation tolerance is ceil(n / 2) cents. Odd n is where ceil and floor differ.
  // Each row is worth 20 euros, so the rows sum to 20n. The total is 20n plus `delta` cents.
  it.each([
    { n: 0, delta: 0.01, ok: false, label: 'n=0 allows no difference (tolerance 0)' },
    { n: 1, delta: 0.01, ok: true, label: 'n=1 allows 1 cent (tolerance 1)' },
    { n: 1, delta: 0.02, ok: false, label: 'n=1 refuses 2 cents' },
    { n: 3, delta: 0.02, ok: true, label: 'n=3 allows 2 cents: ceil(3/2), where floor would give 1' },
    { n: 3, delta: 0.03, ok: false, label: 'n=3 refuses 3 cents' },
  ])('row tolerance: $label', ({ n, delta, ok }) => {
    const rows = Array.from({ length: n }, (_, i) =>
      holdingRow({ assetId: `t${i}`, symbol: `T${i}`, marketValueBase: 20, price: 20, quantity: 1 }),
    )
    const total = 20 * n + delta
    const support = supportFor([holdings(rows, total, { accountScope: SECURITIES_ID })])
    const input = {
      baseCurrency: 'EUR',
      accounts: accounts([acc(SECURITIES_ID, 'Synthetic', 'SECURITIES')]),
      cash: noCash(),
      holdings: new Map([[SECURITIES_ID, holdings(rows, total, { accountScope: SECURITIES_ID })]]),
      assets: support.assets,
      assignments: support.assignments,
    }
    if (ok) expect(() => map.mapPortfolioDetails(input)).not.toThrow()
    else expectShapeError(() => map.mapPortfolioDetails(input), 'do not add up')
  })

  // Finding B: an amount beyond apportionCents' exact range must be a shape error, not a RangeError.
  it('a holding of about 1e10 base units throws kind shape, not a RangeError', () => {
    const big = holdings(
      [holdingRow({ assetId: 'big', symbol: 'BIG', marketValueBase: 1e10, price: 1, quantity: 1 })],
      1e10,
      { accountScope: SECURITIES_ID },
    )
    let caught: unknown
    try {
      map.mapPortfolioDetails(oneAccount(big))
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(WealthfolioError)
    expect((caught as WealthfolioError).kind).toBe('shape')
    expect((caught as Error).message).toContain('get_holdings.holdings[0]')
    expect((caught as Error).message).not.toContain('10000000000')
  })
})

// ---------------------------------------------------------------------------
//  Null money: refused, naming the tool and field, never totalled as zero
// ---------------------------------------------------------------------------

describe('null money is refused with the tool and field named', () => {
  it('get_holdings-null-money: a single account with an unpriced holding names marketValueBase', () => {
    const answer = payload('mcp-tools-call-get_holdings-null-money', holdingsResultSchema)
    expectShapeError(
      () => map.mapPortfolioDetails(oneAccount(answer, '00000000-0000-4000-8000-000000000102')),
      'get_holdings.holdings[0].marketValueBase is null',
    )
  })

  it('get_holdings-null-money-all-accounts: the unpriced row is named by its index and field', () => {
    const answer = payload('mcp-tools-call-get_holdings-null-money-all-accounts', holdingsResultSchema)
    expectShapeError(
      () => map.mapPortfolioDetails(oneAccount(answer)),
      'get_holdings.holdings[6].marketValueBase is null',
    )
  })

  it('a null price on an otherwise valued row names price', () => {
    const answer = holdings([holdingRow({ assetId: 'p1', symbol: 'P1', marketValueBase: 10, price: null, quantity: 1 })], 10)
    expectShapeError(() => map.mapPortfolioDetails(oneAccount(answer)), 'get_holdings.holdings[0].price is null')
  })

  it('a null holdings totalValue names totalValue, even when every row is priced', () => {
    const answer = holdings([holdingRow({ assetId: 'p2', symbol: 'P2', marketValueBase: 10, price: 10, quantity: 1 })], null, {
      accountScope: SECURITIES_ID,
    })
    expectShapeError(() => map.mapPortfolioDetails(oneAccount(answer)), 'get_holdings.totalValue is null')
  })

  it('get_cash_balances-null-base-total: an included account with no base total names the field', () => {
    const cash = payload('mcp-tools-call-get_cash_balances-null-base-total', cashBalancesResultSchema)
    const xtsIndex = cash.accounts.findIndex((entry) => entry.accountCurrency === 'XTS')
    expect(xtsIndex).toBeGreaterThanOrEqual(0)
    const xtsId = cash.accounts[xtsIndex]!.accountId
    const included = accounts([
      acc(SECURITIES_ID, 'Synthetic Brokerage', 'SECURITIES'),
      acc(xtsId, 'Synthetic Odd Currency XTS', 'CASH', { currency: 'XTS' }),
    ])
    const scenario = allClassesScenario()
    const input = {
      ...scenarioInput(scenario, { accounts: included }),
      cash,
      holdings: new Map([
        [SECURITIES_ID, scenario.securities],
        [xtsId, holdings([], 0, { accountScope: xtsId })],
      ]),
    }
    expectShapeError(
      () => map.mapPortfolioDetails(input),
      `get_cash_balances.accounts[${xtsIndex}].totalBaseCurrency is null`,
    )
  })

  it('a null base total on an account that is not included is ignored', () => {
    const cash = payload('mcp-tools-call-get_cash_balances-null-base-total', cashBalancesResultSchema)
    expect(() => map.mapPortfolioDetails(scenarioInput(allClassesScenario(), { cash }))).not.toThrow()
  })

  it('a null account-currency total names its field', () => {
    const cash = cashBalancesResultSchema.parse({
      accounts: [{ accountId: CASH_ID, balances: [{ currency: 'EUR', amount: 5 }], totalAccountCurrency: null, totalBaseCurrency: 5 }],
      baseCurrency: 'EUR',
    })
    expectShapeError(
      () => map.mapAccounts(scenarioInput(allClassesScenario(), { cash })),
      'get_cash_balances.accounts[0].totalAccountCurrency is null',
    )
  })
})

// ---------------------------------------------------------------------------
//  Money exactness and -0
// ---------------------------------------------------------------------------

describe('emitted floats are exact integer cents over 100', () => {
  it('toCents(centsToAmount(c)) equals c for 1000 seeded cents values', () => {
    const random = mulberry32(0x0657)
    for (let i = 0; i < 1000; i++) {
      const cents = Math.floor((random() * 2 - 1) * 1e12)
      expect(toCents(centsToAmount(cents)), `cents ${cents}`).toBe(cents)
    }
  })

  // Known limitation, pinned: the price is rounded to whole cents, so 0.004 emits 0. The value is
  // taken from marketValueBase and does not move.
  it('a sub-cent unit price (0.004) emits marketPrice 0, and the value is unchanged', () => {
    const answer = holdings(
      [holdingRow({ assetId: 'sub', symbol: 'SUB', marketValueBase: 4, price: 0.004, quantity: 1000 })],
      4,
      { accountScope: SECURITIES_ID },
    )
    const { details } = map.mapPortfolioDetails(oneAccount(answer))
    expect(details.holdings[0]!.marketPrice).toBe(0)
    expect(details.holdings[0]!.valueInBaseCurrency).toBe(4)
  })

  it('a holding of 1234.56 comes out as exactly 123456 cents', () => {
    const answer = holdings([holdingRow({ assetId: 'x1', symbol: 'X1', marketValueBase: 1234.56, price: 1, quantity: 1 })], 1234.56, {
      accountScope: SECURITIES_ID,
    })
    const { details } = map.mapPortfolioDetails(oneAccount(answer))
    expect(toCents(details.holdings[0]!.valueInBaseCurrency!)).toBe(123_456)
  })

  it('normalises -0 to 0 on the empty-account fixture (mcp-tools-call-get_holdings-empty-account)', () => {
    const empty = payload('mcp-tools-call-get_holdings-empty-account', holdingsResultSchema)
    expect(empty.holdings).toHaveLength(0)
    // The fixture holds a plain zero, so the negative zero is built here.
    const EMPTY_ID = '00000000-0000-4000-8000-000000000127'
    const answer = holdingsResultSchema.parse({ ...rawPayload('mcp-tools-call-get_holdings-empty-account'), totalValue: -0 })
    const cash = cashBalancesResultSchema.parse({
      accounts: [{ accountId: EMPTY_ID, balances: [{ currency: 'EUR', amount: -0 }], totalAccountCurrency: -0, totalBaseCurrency: -0 }],
      baseCurrency: 'EUR',
    })
    const { accounts: out } = map.mapAccounts({
      baseCurrency: 'EUR',
      accounts: accounts([acc(EMPTY_ID, 'Synthetic Empty', 'SECURITIES')]),
      cash,
      holdings: new Map([[EMPTY_ID, answer]]),
      assets: new Map(),
      assignments: new Map(),
    })
    const first = out.accounts[0]!
    expect(Object.is(first.balance, 0)).toBe(true)
    expect(Object.is(first.balanceInBaseCurrency, 0)).toBe(true)
    expect(Object.is(first.valueInBaseCurrency, 0)).toBe(true)
    expect(Object.is(centsToAmount(-0), 0)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
//  Cash
// ---------------------------------------------------------------------------

describe('cash (mcp-tools-call-get_cash_balances-*)', () => {
  it('emits one LIQUIDITY row per included account with non-zero cash, valued in base currency (D2)', () => {
    const { details } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    const cashRows = details.holdings.filter((row) => row.assetClass === 'LIQUIDITY')
    expect(cashRows.map((row) => row.symbol)).toEqual([`CASH:${SECURITIES_ID}`, `CASH:${CASH_ID}`])
    expect(cashRows[0]).toMatchObject({ quantity: 2634.78, marketPrice: 1, currency: 'EUR', valueInBaseCurrency: 2634.78 })
    expect(cashRows[1]).toMatchObject({ quantity: 1500, valueInBaseCurrency: 1500 })
  })

  it('an included account with no cash entry gets no cash row', () => {
    const cash = cashBalancesResultSchema.parse({ accounts: [], baseCurrency: 'EUR' })
    const { details } = map.mapPortfolioDetails(scenarioInput(allClassesScenario(), { cash }))
    expect(details.holdings.some((row) => row.assetClass === 'LIQUIDITY')).toBe(false)
  })

  it('a negative sub-balance keeps its sign and warns (all-accounts-clean: USD -60 inside a positive base total)', () => {
    const { details, warnings } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    expect(details.holdings.find((row) => row.symbol === `CASH:${SECURITIES_ID}`)?.valueInBaseCurrency).toBe(2634.78)
    expect(warnings.some((w) => w.includes('negative balance'))).toBe(true)
  })

  it('a negative base total stays negative in the cash row and the account balance', () => {
    const cash = cashBalancesResultSchema.parse({
      accounts: [{ accountId: CASH_ID, balances: [{ currency: 'EUR', amount: -50 }], totalAccountCurrency: -50, totalBaseCurrency: -50 }],
      baseCurrency: 'EUR',
    })
    const input = scenarioInput(allClassesScenario(), { cash, accounts: accounts([acc(CASH_ID, 'Overdrawn', 'CASH')]) })
    const { details, warnings } = map.mapPortfolioDetails(input)
    expect(details.holdings.find((row) => row.assetClass === 'LIQUIDITY')?.valueInBaseCurrency).toBe(-50)
    expect(warnings.some((w) => w.includes('negative balance'))).toBe(true)
    expect(map.mapAccounts(input).accounts.accounts[0]?.balance).toBe(-50)
  })

  it('cash for accounts that are not included is ignored (get_cash_balances lists two, one is included)', () => {
    const cash = payload('mcp-tools-call-get_cash_balances', cashBalancesResultSchema)
    const onlySecurities = accounts([acc(SECURITIES_ID, 'Synthetic Brokerage', 'SECURITIES')])
    const { details } = map.mapPortfolioDetails(scenarioInput(allClassesScenario(), { cash, accounts: onlySecurities }))
    expect(details.holdings.map((row) => row.symbol)).not.toContain(`CASH:${CASH_ID}`)
  })

  it('a cash status other than ready throws (synthetic)', () => {
    const cash = cashBalancesResultSchema.parse({
      accounts: [{ accountId: CASH_ID, balances: [{ currency: 'EUR', amount: 5 }], status: 'stale', totalAccountCurrency: 5, totalBaseCurrency: 5 }],
      baseCurrency: 'EUR',
    })
    expectShapeError(
      () => map.mapPortfolioDetails(scenarioInput(allClassesScenario(), { cash })),
      'status is not ready',
    )
  })

  it('a cash status of ready, or absent, is accepted', () => {
    const cash = cashBalancesResultSchema.parse({
      accounts: [{ accountId: CASH_ID, balances: [{ currency: 'EUR', amount: 5 }], totalAccountCurrency: 5, totalBaseCurrency: 5 }],
      baseCurrency: 'EUR',
    })
    expect(() => map.mapPortfolioDetails(scenarioInput(allClassesScenario(), { cash }))).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
//  Accounts
// ---------------------------------------------------------------------------

describe('accounts (mcp-tools-call-get_accounts)', () => {
  it('the fixture accounts are all included and produce one account row each', () => {
    const list = payload('mcp-tools-call-get_accounts', accountsResultSchema)
    const { accounts: out, warnings } = map.mapAccounts({
      baseCurrency: 'EUR',
      accounts: list,
      cash: noCash(),
      holdings: new Map(list.accounts.map((a) => [a.id, holdings([], 0, { accountScope: a.id })])),
      assets: new Map(),
      assignments: new Map(),
    })
    expect(out.accounts.map((a) => a.id)).toEqual(list.accounts.map((a) => a.id))
    expect(warnings).toEqual([])
  })

  it('excludes isActive false and isArchived true, and a missing flag counts as included', () => {
    const list = accounts([
      acc('a', 'Inactive', 'SECURITIES', { isActive: false }),
      acc('b', 'Archived', 'SECURITIES', { isArchived: true }),
      acc('c', 'Missing flags', 'SECURITIES', { isActive: undefined, isArchived: undefined }),
    ])
    const { accounts: out, warnings } = map.mapAccounts({
      baseCurrency: 'EUR',
      accounts: list,
      cash: noCash(),
      holdings: new Map([['c', holdings([], 0, { accountScope: 'c' })]]),
      assets: new Map(),
      assignments: new Map(),
    })
    expect(out.accounts.map((a) => a.id)).toEqual(['c'])
    expect(warnings.some((w) => w.includes('2 account(s) excluded'))).toBe(true)
  })

  it('refuses a duplicate account id', () => {
    const list = accounts([acc('same', 'One', 'SECURITIES'), acc('same', 'Two', 'SECURITIES')])
    expectShapeError(
      () =>
        map.mapAccounts({
          baseCurrency: 'EUR',
          accounts: list,
          cash: noCash(),
          holdings: new Map([['same', holdings([], 0, { accountScope: 'same' })]]),
          assets: new Map(),
          assignments: new Map(),
        }),
      'listed twice',
    )
  })

  it('balance from cash, balanceInBaseCurrency from the base total, value as cash plus priced holdings', () => {
    const { accounts: out } = map.mapAccounts(scenarioInput(allClassesScenario()))
    const securities = out.accounts.find((a) => a.id === SECURITIES_ID)!
    expect(securities).toMatchObject({ balance: 2634.78, balanceInBaseCurrency: 2634.78, valueInBaseCurrency: 5000 })
    expect(out.accounts.find((a) => a.id === CASH_ID)).toMatchObject({ balance: 1500, valueInBaseCurrency: 1500 })
    expect(out.accounts[0]).not.toHaveProperty('activitiesCount')
    expect(out.accounts[0]).not.toHaveProperty('isExcluded')
  })

  // Finding A: the holdings-level warnings (D3 unmapped class) must reach the accounts caller too.
  it('an ALTERNATIVES holding warning reaches the mapAccounts output (finding A)', () => {
    const { warnings } = map.mapAccounts(scenarioInput(allClassesScenario()))
    expect(warnings.some((w) => w.includes('"ALTERNATIVES"'))).toBe(true)
  })

  it('an archived account is left out of mapAccounts, and a warning says so', () => {
    const list = accounts([
      acc(SECURITIES_ID, 'Synthetic Brokerage', 'SECURITIES'),
      acc(CASH_ID, 'Synthetic Cash Account', 'CASH', { isArchived: true }),
    ])
    const { accounts: out, warnings } = map.mapAccounts(scenarioInput(allClassesScenario(), { accounts: list }))
    expect(out.accounts.map((a) => a.id)).toEqual([SECURITIES_ID])
    expect(warnings.some((w) => w.includes('excluded'))).toBe(true)
  })

  it('a CASH account with positions warns, and a non-TRANSACTIONS tracking mode warns', () => {
    const scenario = allClassesScenario()
    const list = accounts([
      acc(SECURITIES_ID, 'Synthetic Brokerage', 'SECURITIES', { trackingMode: 'HOLDINGS' }),
      acc(CASH_ID, 'Mislabelled', 'CASH'),
    ])
    const positionsInCash = holdings([holdingRow({ assetId: 'c1', symbol: 'C1', marketValueBase: 5, price: 5, quantity: 1 })], 5, {
      accountScope: CASH_ID,
    })
    const { warnings } = map.mapAccounts({
      ...scenarioInput(scenario, { accounts: list }),
      holdings: new Map([
        [SECURITIES_ID, scenario.securities],
        [CASH_ID, positionsInCash],
      ]),
      assets: new Map([...scenario.assets, ['c1', assetOf('c1', 'C1', 'C1000000000')]]),
      assignments: new Map([...scenario.assignments, ['c1', taxonomyOf('c1', [['EQUITY', 10_000]])]]),
    })
    expect(warnings.some((w) => w.includes('is a CASH account but holds positions'))).toBe(true)
    expect(warnings.some((w) => w.includes('trackingMode is not TRANSACTIONS'))).toBe(true)
  })

  it('account kind evidence: the CASH account is cash and the SECURITIES account is investment (ghostfolioKind)', () => {
    const { accounts: out } = map.mapAccounts(scenarioInput(allClassesScenario()))
    const kindOf = (id: string): string => {
      const account = out.accounts.find((a) => a.id === id)!
      return ghostfolioKind({
        externalId: id,
        name: account.name,
        activitiesCount: null,
        balanceCents: toCents(account.balanceInBaseCurrency!),
        valueCents: toCents(account.valueInBaseCurrency!),
      })
    }
    const cashAccount = out.accounts.find((a) => a.id === CASH_ID)!
    expect(cashAccount.valueInBaseCurrency).toBe(cashAccount.balance)
    expect(kindOf(CASH_ID)).toBe('cash')
    const securities = out.accounts.find((a) => a.id === SECURITIES_ID)!
    expect(securities.valueInBaseCurrency!).toBeGreaterThan(securities.balance)
    expect(kindOf(SECURITIES_ID)).toBe('investment')
  })
})

// ---------------------------------------------------------------------------
//  Valuation history
// ---------------------------------------------------------------------------

const DAY0 = Date.parse('2025-07-19T00:00:00Z')
const DAY_MS = 86_400_000
const HIST_ACC = '00000000-0000-4000-8000-000000000301'
const OTHER_ACC = '00000000-0000-4000-8000-000000000302'
/**
 * A `get_holdings` answer for a history test: `n` priced rows (no null price, no null value), scoped
 * to HIST_ACC. The D4 gate reads it, so a history test with a priced account passes the gate.
 */
function pricedHoldings(n: number, accountScope: string | null = HIST_ACC): WealthfolioHoldings {
  const rows = Array.from({ length: n }, (_, i) =>
    holdingRow({ assetId: `hp${i}`, symbol: `HP${i}`, marketValueBase: 10, price: 10, quantity: 1 }),
  )
  return holdings(rows, 10 * n, { accountScope })
}
/** The earliest activity date of the synthetic history: the first day of the 501-day fixture. */
const FIRST_ACTIVITY = '2025-07-19'
const isoDay = (offset: number): string => new Date(DAY0 + offset * DAY_MS).toISOString().slice(0, 10)
const offsetOf = (date: string): number => Math.round((Date.parse(`${date}T00:00:00Z`) - DAY0) / DAY_MS)

/** One synthetic window of consecutive days, offsets from 2025-07-19. */
function historyWindow(
  fromOffset: number,
  count: number,
  valueFor: (offset: number) => number,
  accountScope: string = HIST_ACC,
): WealthfolioValuationHistory {
  return valuationHistoryResultSchema.parse({
    accountScope,
    valuations: Array.from({ length: count }, (_, i) => ({
      date: isoDay(fromOffset + i),
      totalValue: valueFor(fromOffset + i),
      currency: 'EUR',
    })),
    currency: 'EUR',
    truncated: false,
    originalCount: count,
  })
}

describe('stitchHistory over the 501-day shape (mcp-tools-call-get_valuation_history)', () => {
  it('two 400-day windows overlapping by 299 days stitch into 501 points, with no duplicates', () => {
    const value = (offset: number) => 1000 + offset * 3
    const { chart, warnings } = map.stitchHistory({
      baseCurrency: 'EUR',
      accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [historyWindow(101, 400, value), historyWindow(0, 400, value)], }],
    })
    expect(chart).toHaveLength(501)
    expect(chart[0]).toEqual({ date: '2025-07-19', value: 1000 })
    expect(chart.at(-1)?.date).toBe('2026-12-01')
    expect(new Set(chart.map((p) => p.date)).size).toBe(501)
    expect(warnings).toEqual([])
  })

  it('identical duplicate dates merge, and the order of the windows does not matter', () => {
    const value = (o: number) => 7 * o
    const first = historyWindow(0, 20, value)
    const second = historyWindow(10, 20, value)
    const forward = map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [first, second], }] })
    const reverse = map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [second, first], }] })
    expect(forward.chart).toEqual(reverse.chart)
    expect(forward.chart).toHaveLength(30)
  })

  it('conflicting values for the same date throw', () => {
    const a = historyWindow(0, 400, (o) => 1000 + o)
    const b = historyWindow(101, 400, (o) => (o === 200 ? 1 : 1000 + o))
    expectShapeError(
      () => map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [a, b], }] }),
      'conflicts',
    )
  })

  // Finding 1: the 501-day fixture is an "all" answer. Fed as one account it must throw on scope,
  // before truncation is even read. The truncation rule is tested below with an account-scoped copy.
  it('the 501-day fixture (accountScope "all") fed as one account throws on scope (finding 1)', () => {
    const allScope = payload('mcp-tools-call-get_valuation_history', valuationHistoryResultSchema)
    expect(allScope.accountScope).toBe('all')
    expectShapeError(
      () => map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [allScope], }] }),
      'get_valuation_history answered for a different account',
    )
  })

  it('refuses a truncated window (the 501-day fixture returns 400 points and says so), once it is scoped to the account', () => {
    const truncated = valuationHistoryResultSchema.parse({ ...rawPayload('mcp-tools-call-get_valuation_history'), accountScope: HIST_ACC })
    expect(truncated.truncated).toBe(true)
    expectShapeError(
      () => map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [truncated], }] }),
      'is truncated',
    )
  })

  it('throws on a null point total', () => {
    const answer = valuationHistoryResultSchema.parse({
      accountScope: HIST_ACC,
      valuations: [{ date: '2026-03-01', totalValue: null, currency: 'EUR' }],
      currency: 'EUR',
    })
    expectShapeError(
      () => map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [answer], }] }),
      'totalValue is null',
    )
  })

  it('portfolio-wide value is the sum of the included accounts on the union of dates (D5)', () => {
    const { chart } = map.stitchHistory({
      baseCurrency: 'EUR',
      accounts: [
        { accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [historyWindow(0, 10, () => 100)] },
        { accountId: OTHER_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1, OTHER_ACC), windows: [historyWindow(0, 10, () => 50, OTHER_ACC)] },
      ],
    })
    expect(chart).toHaveLength(10)
    expect(chart.every((point) => point.value === 150)).toBe(true)
  })

  // Finding 1: the straddling fixture is an "all" answer. Fed as one account it must throw on scope.
  it('the straddling-first-activity fixture (accountScope "all") throws on scope when fed as one account (finding 1)', () => {
    const allScope = payload('mcp-tools-call-get_valuation_history-straddling-first-activity', valuationHistoryResultSchema)
    expect(allScope.accountScope).toBe('all')
    expectShapeError(
      () => map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [allScope], }] }),
      'get_valuation_history answered for a different account',
    )
  })

  it('an account that starts later contributes zero before its first date (straddling-first-activity, re-scoped to the account)', () => {
    const straddling = valuationHistoryResultSchema.parse({ ...rawPayload('mcp-tools-call-get_valuation_history-straddling-first-activity'), accountScope: HIST_ACC })
    expect(straddling.valuations[0]?.date).toBe('2026-03-01')
    // An account that runs across the same days, value 100 euros every day, ending on the same date.
    const earlier = historyWindow(offsetOf('2026-02-27'), 8, () => 100)
    const { chart } = map.stitchHistory({
      baseCurrency: 'EUR',
      accounts: [
        { accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [earlier], },
        { accountId: OTHER_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1, OTHER_ACC), windows: [{ ...straddling, accountScope: OTHER_ACC }] },
      ],
    })
    const byDate = Object.fromEntries(chart.map((p) => [p.date, p.value]))
    // Before the straddling account's first activity, only the earlier account counts.
    expect(byDate['2026-02-27']).toBe(100)
    // From its first date, the straddling account adds its own 1000 euros.
    expect(byDate['2026-03-01']).toBe(1100)
  })

  // Finding 1: the before-first-activity fixture is an "all" answer, so it throws on scope as one account.
  it('the before-first-activity fixture (accountScope "all") throws on scope when fed as one account (finding 1)', () => {
    const allScope = payload('mcp-tools-call-get_valuation_history-before-first-activity', valuationHistoryResultSchema)
    expect(allScope.accountScope).toBe('all')
    expectShapeError(
      () => map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [allScope], }] }),
      'get_valuation_history answered for a different account',
    )
  })

  it('an account with no points (before-first-activity, re-scoped to the account) contributes nothing and warns', () => {
    const empty = valuationHistoryResultSchema.parse({ ...rawPayload('mcp-tools-call-get_valuation_history-before-first-activity'), accountScope: HIST_ACC })
    const { chart, warnings } = map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [empty], }] })
    expect(chart).toEqual([])
    expect(warnings.some((w) => w.includes('no valuation history'))).toBe(true)
  })

  it('throws when one account ends before the others', () => {
    expectShapeError(
      () =>
        map.stitchHistory({
          baseCurrency: 'EUR',
          accounts: [
            { accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [historyWindow(0, 10, () => 100)] },
            { accountId: OTHER_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1, OTHER_ACC), windows: [historyWindow(0, 5, () => 50, OTHER_ACC)] },
          ],
        }),
      'ends before the others',
    )
  })

  it('throws on a gap inside one account series', () => {
    const gappy = valuationHistoryResultSchema.parse({
      accountScope: HIST_ACC,
      valuations: [
        { date: '2026-03-01', totalValue: 1, currency: 'EUR' },
        { date: '2026-03-03', totalValue: 1, currency: 'EUR' },
      ],
      currency: 'EUR',
    })
    expectShapeError(
      () => map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [gappy], }] }),
      'gap',
    )
  })

  // Item 1: the D4 gate reads the holdings answer, so that answer must be for THIS account. A priced
  // answer for another account must not satisfy the gate for account A.
  it('a priced holdings answer scoped to another account, passed as account A, throws (item 1)', () => {
    const otherAccountPriced = pricedHoldings(1, OTHER_ACC)
    expect(map.hasUnpricedHoldings(otherAccountPriced)).toBe(false)
    expectShapeError(
      () =>
        map.stitchHistory({
          baseCurrency: 'EUR',
          accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: otherAccountPriced, windows: [historyWindow(0, 3, () => 1)] }],
        }),
      'holdings answered for a different account',
    )
  })

  it('a holdings answer with a null accountScope throws, even when priced (item 1)', () => {
    expectShapeError(
      () =>
        map.stitchHistory({
          baseCurrency: 'EUR',
          accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1, null), windows: [historyWindow(0, 3, () => 1)] }],
        }),
      'holdings answered for a different account',
    )
  })

  // Item 2: two entries for one account would double-count its series. That is refused outright.
  it('two entries with the same accountId throw, rather than summing one account twice (item 2)', () => {
    expectShapeError(
      () =>
        map.stitchHistory({
          baseCurrency: 'EUR',
          accounts: [
            { accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [historyWindow(0, 10, () => 100)] },
            { accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [historyWindow(0, 10, () => 50)] },
          ],
        }),
      'listed twice',
    )
  })

  // D4 gate, driven by the holdings answer itself. No caller-supplied flag can say "priced".
  it('a null price in the holdings answer refuses the series, with no flag supplied (D4)', () => {
    const unpricedAnswer = holdings(
      [holdingRow({ assetId: 'np1', symbol: 'NP1', marketValueBase: 10, price: null, quantity: 1 })],
      10,
      { accountScope: HIST_ACC },
    )
    const history = valuationHistoryResultSchema.parse({
      accountScope: HIST_ACC,
      valuations: [{ date: '2026-03-01', totalValue: 10, currency: 'EUR' }],
      currency: 'EUR',
    })
    expectShapeError(
      () =>
        map.stitchHistory({
          baseCurrency: 'EUR',
          accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: unpricedAnswer, windows: [history] }],
        }),
      'unpriced',
    )
  })

  it('refuses the series while any holding is unpriced (get_holdings-null-money with get_valuation_history-null-money, D4)', () => {
    // Both fixtures are scoped to other accounts ("102" and "all"). Re-scoped to HIST_ACC so the
    // scope gate passes and the D4 gate is the one under test.
    const unpriced = holdingsResultSchema.parse({ ...rawPayload('mcp-tools-call-get_holdings-null-money'), accountScope: HIST_ACC })
    expect(map.hasUnpricedHoldings(unpriced)).toBe(true)
    const history = valuationHistoryResultSchema.parse({ ...rawPayload('mcp-tools-call-get_valuation_history-null-money'), accountScope: HIST_ACC })
    expect(() =>
      map.stitchHistory({
        baseCurrency: 'EUR',
        accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: unpriced, windows: [history] }],
      }),
    ).toThrow(/unpriced/)
  })

  it('a priced account is not refused (get_holdings-all-classes has no unpriced row)', () => {
    const priced = payload('mcp-tools-call-get_holdings-all-classes', holdingsResultSchema)
    expect(map.hasUnpricedHoldings(priced)).toBe(false)
    expect(() =>
      map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [historyWindow(0, 3, () => 1)], }] }),
    ).not.toThrow()
  })

  // Finding 1: a history answer must be for the account the caller asked for.
  it('a history answer scoped to "all" is refused as one account (finding 1)', () => {
    const allScope = valuationHistoryResultSchema.parse({
      accountScope: 'all',
      valuations: [{ date: '2026-03-01', totalValue: 1, currency: 'EUR' }],
      currency: 'EUR',
    })
    expectShapeError(
      () =>
        map.stitchHistory({
          baseCurrency: 'EUR',
          accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [allScope], }],
        }),
      'get_valuation_history answered for a different account',
    )
  })

  it('a history answer scoped to a different account id is refused (finding 1)', () => {
    const otherScope = historyWindow(0, 3, () => 1, OTHER_ACC)
    expectShapeError(
      () =>
        map.stitchHistory({
          baseCurrency: 'EUR',
          accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [otherScope], }],
        }),
      'get_valuation_history answered for a different account',
    )
  })

  it('a history answer with no accountScope is refused (finding 1)', () => {
    const absent = valuationHistoryResultSchema.parse({
      valuations: [{ date: '2026-03-01', totalValue: 1, currency: 'EUR' }],
      currency: 'EUR',
    })
    expectShapeError(
      () =>
        map.stitchHistory({
          baseCurrency: 'EUR',
          accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [absent], }],
        }),
      'get_valuation_history answered for a different account',
    )
  })

  // Finding 8's counterpart on history: an impossible calendar date (2026-02-30 rolls over in Date.parse).
  it('a date that is not a real calendar day is refused: 2026-02-30 (finding 7)', () => {
    const impossible = valuationHistoryResultSchema.parse({
      accountScope: HIST_ACC,
      valuations: [{ date: '2026-02-30', totalValue: 1, currency: 'EUR' }],
      currency: 'EUR',
    })
    expectShapeError(
      () =>
        map.stitchHistory({
          baseCurrency: 'EUR',
          accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [impossible], }],
        }),
      'is not a real calendar date',
    )
  })

  // Finding 9: a holdings-mode account, or one with positions but no history, must warn rather than count silently as zero.
  it('a HOLDINGS-mode account warns that its history is not a transaction history (finding 9)', () => {
    const { warnings } = map.stitchHistory({
      baseCurrency: 'EUR',
      accounts: [
        { accountId: HIST_ACC, trackingMode: 'HOLDINGS', holdings: pricedHoldings(1), windows: [historyWindow(0, 3, () => 1)], },
      ],
    })
    expect(warnings.some((w) => w.includes('is not TRANSACTIONS'))).toBe(true)
  })

  it('an account with positions but an empty series warns and is not counted silently (finding 9)', () => {
    const { chart, warnings } = map.stitchHistory({
      baseCurrency: 'EUR',
      accounts: [
        { accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(2), windows: [historyWindow(0, 3, () => 1)] },
        {
          accountId: OTHER_ACC,
          trackingMode: 'TRANSACTIONS',
          holdings: pricedHoldings(2, OTHER_ACC),
          windows: [valuationHistoryResultSchema.parse({ accountScope: OTHER_ACC, valuations: [], currency: 'EUR' })],
        },
      ],
    })
    expect(chart).toHaveLength(3)
    expect(warnings.some((w) => w.includes('has positions but no valuation history'))).toBe(true)
  })

  it('an account with no positions and no history is absence, not a warning about positions (finding 9)', () => {
    const { warnings } = map.stitchHistory({
      baseCurrency: 'EUR',
      accounts: [
        { accountId: OTHER_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(0, OTHER_ACC), windows: [] },
      ],
    })
    expect(warnings.some((w) => w.includes('has positions but no valuation history'))).toBe(false)
  })

  it('a currency other than the base throws, on a window or on one point', () => {
    const wrongWindow = valuationHistoryResultSchema.parse({
      accountScope: HIST_ACC,
      valuations: [{ date: '2026-03-01', totalValue: 1, currency: 'EUR' }],
      currency: 'USD',
    })
    expectShapeError(
      () => map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [wrongWindow], }] }),
      'get_valuation_history[0].currency does not match',
    )
    const wrongPoint = valuationHistoryResultSchema.parse({
      accountScope: HIST_ACC,
      valuations: [{ date: '2026-03-01', totalValue: 1, currency: 'USD' }],
      currency: 'EUR',
    })
    expectShapeError(
      () => map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [wrongPoint], }] }),
      'valuations[0].currency does not match',
    )
  })
})

// ---------------------------------------------------------------------------
//  Performance
// ---------------------------------------------------------------------------

describe('mapPerformance (mcp-tools-call-get_performance)', () => {
  // The fixture is a `period: 1Y` capture. It proves the conversion and the field, not the period.
  const fixture = () => payload('mcp-tools-call-get_performance', performanceResultSchema)
  const allAccounts = () => accounts([acc(SECURITIES_ID, 'Synthetic', 'SECURITIES'), acc(CASH_ID, 'Cash', 'CASH')])
  // Finding 3: the 1Y fixture cannot be a full-history answer. For the TWR-arithmetic tests a
  // full-history answer is built from the same figures, with a window starting before any activity.
  const fullHistory = () => ({ ...rawPayload('mcp-tools-call-get_performance'), periodStartDate: '2020-01-01' })
  const fullHistoryAnswer = () => performanceResultSchema.parse(fullHistory())

  it('TWR is the cumulative returns.twr fraction, never annualizedTwr', () => {
    const out = map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: fullHistoryAnswer(), accounts: allAccounts(), firstActivityDate: FIRST_ACTIVITY })
    expect(out.performance?.netPerformancePercentage).toBe(0.15043676)
    expect(out.performance?.netPerformancePercentage).not.toBe(0.15054719)
  })

  it('the fraction becomes 1504 basis points exactly once, through reportedTwrBp', () => {
    const out = map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: fullHistoryAnswer(), accounts: allAccounts(), firstActivityDate: FIRST_ACTIVITY })
    expect(out.performance).toBeDefined()
    expect(reportedTwrBp({ chart: [], performance: out.performance! })).toBe(1504)
  })

  it('range undefined and max both map to ALL, given a full-history answer and the first activity date', () => {
    const full = fullHistoryAnswer()
    expect(map.mapPerformance({ baseCurrency: 'EUR', range: undefined, performance: full, accounts: allAccounts(), firstActivityDate: FIRST_ACTIVITY }).period).toBe('ALL')
    expect(map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: full, accounts: allAccounts(), firstActivityDate: FIRST_ACTIVITY }).period).toBe('ALL')
  })

  it('range max is refused without a first activity date, so the full history cannot be confirmed', () => {
    expect(() =>
      map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: fullHistoryAnswer(), accounts: allAccounts() }),
    ).toThrow(/needs the first activity date/)
  })


  // Finding 3. The fixture answer is a 1Y window (periodStartDate 2025-12-01, periodEndDate 2026-12-01).
  // Mapping it as max/ALL would report a one-year TWR as the full history, so it must throw.
  it('a 1Y answer requested as max throws, because the answer does not cover the full history', () => {
    expectShapeError(
      () => map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: fixture(), accounts: allAccounts(), firstActivityDate: FIRST_ACTIVITY }),
      'get_performance is not the full history',
    )
  })

  // Finding (d): the 1Y window is checked on the calendar, so Feb 29 ends are the test.
  it('a 1Y window ending 2028-02-29 is accepted from 2027-02-28, and refused from 2027-03-01', () => {
    const leap = (start: string) =>
      performanceResultSchema.parse({ ...rawPayload('mcp-tools-call-get_performance'), periodStartDate: start, periodEndDate: '2028-02-29' })
    expect(map.mapPerformance({ baseCurrency: 'EUR', range: '1Y', performance: leap('2027-02-28'), accounts: allAccounts() }).period).toBe('1Y')
    expectShapeError(
      () => map.mapPerformance({ baseCurrency: 'EUR', range: '1Y', performance: leap('2027-03-01'), accounts: allAccounts() }),
      'get_performance is not a one-year window',
    )
  })

  it('a 1Y answer requested as 1Y is accepted and mapped as 1Y', () => {
    const out = map.mapPerformance({ baseCurrency: 'EUR', range: '1Y', performance: fixture(), accounts: allAccounts() })
    expect(out.period).toBe('1Y')
    expect(out.performance?.netPerformancePercentage).toBe(0.15043676)
  })

  // Changed (finding 3): '1Y' used to throw here. It is now a supported range, and it maps to 1Y.
  it.each(['ALL', '1M', 'YTD'])('range %s throws and is never mapped to ALL', (range) => {
    expect(() =>
      map.mapPerformance({ baseCurrency: 'EUR', range, performance: fixture(), accounts: allAccounts() }),
    ).toThrow(/only the full history/)
  })

  // Finding 8: a negative cumulative return keeps its sign through the fraction and into basis points.
  it('a negative returns.twr fraction maps to a negative basis-point figure (-0.052 gives -520 bp)', () => {
    const negative = performanceResultSchema.parse({
      ...fullHistory(),
      returns: { twr: -0.052, annualizedTwr: -0.05 },
    })
    const out = map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: negative, accounts: allAccounts(), firstActivityDate: FIRST_ACTIVITY })
    expect(out.performance?.netPerformancePercentage).toBe(-0.052)
    expect(reportedTwrBp({ chart: [], performance: out.performance! })).toBe(-520)
  })

  it('a dataQuality status other than ok omits TWR and warns', () => {
    const degraded = performanceResultSchema.parse({ ...fullHistory(), dataQuality: { status: 'partial' } })
    const out = map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: degraded, accounts: allAccounts(), firstActivityDate: FIRST_ACTIVITY })
    expect(out.performance).toBeUndefined()
    expect(out.warnings.some((w) => w.includes('data quality'))).toBe(true)
  })

  it('a null twr omits the performance block', () => {
    const nullTwr = performanceResultSchema.parse({
      ...fullHistory(),
      returns: { twr: null, annualizedTwr: 0.1 },
    })
    const out = map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: nullTwr, accounts: allAccounts(), firstActivityDate: FIRST_ACTIVITY })
    expect(out.performance).toBeUndefined()
  })

  it('an excluded account omits TWR and warns (D5)', () => {
    const withExcluded = accounts([acc(SECURITIES_ID, 'Synthetic', 'SECURITIES'), acc(CASH_ID, 'Cash', 'CASH', { isArchived: true })])
    const out = map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: fullHistoryAnswer(), accounts: withExcluded, firstActivityDate: FIRST_ACTIVITY })
    expect(out.performance).toBeUndefined()
    expect(out.warnings.some((w) => w.includes('excluded'))).toBe(true)
  })

  it('an inactive account also counts as excluded (D5)', () => {
    const withInactive = accounts([acc(SECURITIES_ID, 'Synthetic', 'SECURITIES'), acc(CASH_ID, 'Cash', 'CASH', { isActive: false })])
    expect(map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: fullHistoryAnswer(), accounts: withInactive, firstActivityDate: FIRST_ACTIVITY }).performance).toBeUndefined()
  })

  it('a currency other than the base throws', () => {
    const usd = performanceResultSchema.parse({ ...fullHistory(), currency: 'USD' })
    expectShapeError(
      () => map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: usd, accounts: allAccounts(), firstActivityDate: FIRST_ACTIVITY }),
      'get_performance.currency does not match',
    )
  })
})

// ---------------------------------------------------------------------------
//  Base-currency assertions across the five tools
// ---------------------------------------------------------------------------

describe('base-currency assertions across the five tools', () => {
  it('get_holdings: a top-level currency other than the base throws', () => {
    const answer = holdings([], 0, { currency: 'USD', accountScope: SECURITIES_ID })
    expectShapeError(() => map.mapPortfolioDetails(oneAccount(answer)), 'get_holdings.currency does not match')
  })

  it('get_cash_balances: a baseCurrency other than the base throws', () => {
    const cash = cashBalancesResultSchema.parse({ accounts: [], baseCurrency: 'USD' })
    expectShapeError(
      () => map.mapPortfolioDetails(scenarioInput(allClassesScenario(), { cash })),
      'get_cash_balances.baseCurrency does not match',
    )
  })

  it('get_valuation_history: a window currency other than the base throws', () => {
    const usdWindow = valuationHistoryResultSchema.parse({
      accountScope: HIST_ACC,
      valuations: [{ date: '2026-03-01', totalValue: 1, currency: 'USD' }],
      currency: 'USD',
    })
    expectShapeError(
      () => map.stitchHistory({ baseCurrency: 'EUR', accounts: [{ accountId: HIST_ACC, trackingMode: 'TRANSACTIONS', holdings: pricedHoldings(1), windows: [usdWindow], }] }),
      'does not match',
    )
  })

  it('get_performance: a currency other than the base throws', () => {
    const usd = performanceResultSchema.parse({ ...rawPayload('mcp-tools-call-get_performance'), currency: 'USD' })
    expect(() =>
      map.mapPerformance({ baseCurrency: 'EUR', range: 'max', performance: usd, accounts: accounts([]), firstActivityDate: FIRST_ACTIVITY }),
    ).toThrow(/does not match/)
  })

  it('get_asset_allocation has no mapper here, and get_accounts carries no currency assertion', () => {
    // Allocation is not an input to the mapper (its classes come from taxonomy assignments).
    // get_accounts currency is per account, not a base-currency answer, and is not asserted.
    expect(Object.keys(map)).not.toContain('mapAllocation')
  })

  it('the configured base currency must itself be a currency code', () => {
    expect(() => map.stitchHistory({ baseCurrency: 'euro', accounts: [] })).toThrow(/currency code/)
  })
})

// ---------------------------------------------------------------------------
//  ISIN
// ---------------------------------------------------------------------------

describe('calendar dates in a history series (finding 7)', () => {
  const series = (date: string) =>
    map.stitchHistory({
      baseCurrency: 'EUR',
      accounts: [
        {
          accountId: HIST_ACC,
          trackingMode: 'TRANSACTIONS',
          holdings: pricedHoldings(1),
          windows: [
            valuationHistoryResultSchema.parse({
              accountScope: HIST_ACC,
              valuations: [{ date, totalValue: 1, currency: 'EUR' }],
              currency: 'EUR',
            }),
          ],
                  },
      ],
    })

  it('accepts 2028-02-29 (leap year) and refuses 2027-02-29', () => {
    expect(series('2028-02-29').chart).toHaveLength(1)
    expectShapeError(() => series('2027-02-29'), 'is not a real calendar date')
  })

  it('1900 is not a leap year and 2000 is', () => {
    expectShapeError(() => series('1900-02-29'), 'is not a real calendar date')
    expect(series('2000-02-29').chart).toHaveLength(1)
  })

  it.each([
    ['2026-01-31', true], ['2026-02-28', true], ['2026-03-31', true], ['2026-04-30', true],
    ['2026-05-31', true], ['2026-06-30', true], ['2026-07-31', true], ['2026-08-31', true],
    ['2026-09-30', true], ['2026-10-31', true], ['2026-11-30', true], ['2026-12-31', true],
    ['2026-02-29', false], ['2026-04-31', false], ['2026-06-31', false], ['2026-09-31', false],
    ['2026-11-31', false], ['2026-00-10', false], ['2026-13-01', false], ['2026-01-00', false],
  ])('%s is %s', (date, ok) => {
    if (ok) expect(series(date).chart).toHaveLength(1)
    else expectShapeError(() => series(date), 'date is not')
  })
})

// `isinFromAsset` is no longer exported. Its normalisation is observed through the mapper, which
// keys a row on the ISIN it reports (the row's `isin` field).
describe('ISIN normalisation (through mapPortfolioDetails)', () => {
  const rowIsin = (isin: string | null | undefined): string | undefined => {
    const answer = holdings([holdingRow({ assetId: 'isn', symbol: 'ISN', marketValueBase: 10, price: 10, quantity: 1 })], 10, {
      accountScope: SECURITIES_ID,
    })
    const support = {
      assets: new Map([['isn', assetOf('isn', 'ISN', isin)]]),
      assignments: new Map([['isn', taxonomyOf('isn', [['EQUITY', 10_000]])]]),
    }
    return map.mapPortfolioDetails({ ...oneAccount(answer), ...support }).details.holdings[0]!.isin ?? undefined
  }

  it('reads the ISIN a get_asset answer carries (mcp-tools-call-get_asset)', () => {
    const asset = payload('mcp-tools-call-get_asset', assetResultSchema)
    expect(asset.asset.isin).toBe('ZZ00000000036')
  })

  it('trims and uppercases; an empty, blank, null or missing ISIN leaves the row without one', () => {
    expect(rowIsin('  zz00000000010 ')).toBe('ZZ00000000010')
    expect(rowIsin('')).toBeUndefined()
    expect(rowIsin('   ')).toBeUndefined()
    expect(rowIsin(null)).toBeUndefined()
    expect(rowIsin(undefined)).toBeUndefined()
  })

  it('does not validate the format: a 13-character value that is not a real ISIN passes through', () => {
    expect(rowIsin('NOTAREALISIN0')).toBe('NOTAREALISIN0')
  })

  it('an asset with no ISIN keys its row on the symbol, and the snapshot keeps it', () => {
    const { details } = map.mapPortfolioDetails(scenarioInput(allClassesScenario()))
    const unclassified = details.holdings.find((row) => row.symbol === 'ZZ00000000069')
    expect(unclassified?.isin).toBeUndefined()
    const snapshots = toHoldingSnapshots('2026-12-01', details, 'EUR')
    expect(snapshots.find((row) => row.instrument === 'ZZ00000000069')).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
//  Exports and the source scan
// ---------------------------------------------------------------------------

/** Source with comments removed, so the words in prose do not count as code. */
const stripComments = (code: string): string =>
  code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')

describe('map.ts exports and source', () => {
  const SOURCE = 'src/adapters/wealthfolio/map.ts'

  it('exports exactly what PR-4C needs', () => {
    expect(Object.keys(map).sort()).toEqual(
      ['hasUnpricedHoldings', 'mapAccounts', 'mapPerformance', 'mapPortfolioDetails', 'stitchHistory'].sort(),
    )
  })

  it('has no fetch, no client import, no transport, and no money fallback to zero', () => {
    const code = stripComments(readFileSync(SOURCE, 'utf8'))
    expect(code).not.toMatch(/\bfetch\b/)
    expect(code).not.toMatch(/from ['"][^'"]*client\.ts['"]/)
    expect(code).not.toMatch(/\?\?\s*0\b/)
    expect(code).not.toMatch(/\|\|\s*0\b/)
    expect(code).not.toMatch(/\bnode:(http|https|net|tls|dgram)\b/)
  })

  it('has exactly these source files in the adapter directory (read.ts added in PR-4C, provider.ts in PR-5a)', () => {
    const files = readdirSync('src/adapters/wealthfolio').filter((name) => name.endsWith('.ts')).sort()
    expect(files).toEqual([
      'allowlist.ts',
      'classes.ts',
      'client.ts',
      'map.ts',
      'probe.ts',
      'provider.ts',
      'read.ts',
      'types.ts',
    ])
  })
})

/** A small seeded PRNG (mulberry32), so every run draws the same values. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
