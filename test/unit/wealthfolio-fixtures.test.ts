/**
 * The per-account captures (`accounts-set`, #657 PR-4C) and the fake server that replays them.
 *
 * Two things are checked. The fake answers each capture for exactly its arguments, through
 * the real client. And the captures agree with each other: asset ids and ISINs line up across
 * holdings, `get_asset` and taxonomy, each account's holdings plus cash match its valuation on
 * the capture date, valuation windows are contiguous and at most 400 days, and the capped
 * answer is 100 rows with `truncated` true. The capture date is `CAPTURE_DATE` in the README.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  startFakeWealthfolio,
  type FakeWealthfolio,
} from '../../scripts/fake-backend/wealthfolio-server.ts'
import {
  fetchAccountsRaw,
  fetchAssetRaw,
  fetchCashBalancesRaw,
  fetchHoldingsRaw,
  fetchPerformanceRaw,
  fetchTaxonomyAssignmentsRaw,
  fetchValuationHistoryRaw,
  HISTORY_MAX_DAYS,
  HOLDINGS_CAP,
  isHoldingsCapped,
  resetWealthfolioSession,
} from '../../src/adapters/wealthfolio/client.ts'
import { TEST_PAT, wealthfolioDb } from '../helpers/wealthfolio.ts'

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'wealthfolio')
const CAPTURE_DATE = '2026-12-02'
const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

/** The placeholder ids the sanitised captures use (see the README). */
const ACCOUNT = { A: ID(201), B: ID(202), C: ID(203), D: ID(204) } as const
const ASSET = {
  ZZALPHA: ID(211),
  ZZBONDB: ID(212),
  ZZMIXED: ID(213),
  ZZUNCLS: ID(214),
  ZZSHARE: ID(215),
  ZZNOISIN: ID(216),
  ZZARCHV: ID(217),
} as const
const ISIN: Record<string, string | undefined> = {
  ZZALPHA: 'ZZ0000001014',
  ZZBONDB: 'ZZ0000002020',
  ZZMIXED: 'ZZ0000003036',
  ZZUNCLS: 'ZZ0000004042',
  ZZSHARE: 'ZZ0000005056',
  ZZNOISIN: undefined,
  ZZARCHV: 'ZZ0000006062',
}

/** The structuredContent of one committed `accounts-set` capture. */
function capture(tool: string, variant: string): Record<string, unknown> {
  const suffix = variant === '' ? '' : `-${variant}`
  const file = join(FIXTURES, `mcp-tools-call-${tool}-accounts-set${suffix}.json`)
  const body = JSON.parse(readFileSync(file, 'utf8')) as {
    response: { body: { result: { structuredContent: Record<string, unknown> } } }
  }
  return body.response.body.result.structuredContent
}

/** The request arguments the capture was made with. */
function capturedArgs(tool: string, variant: string): Record<string, unknown> {
  const suffix = variant === '' ? '' : `-${variant}`
  const file = join(FIXTURES, `mcp-tools-call-${tool}-accounts-set${suffix}.json`)
  const body = JSON.parse(readFileSync(file, 'utf8')) as {
    request: { body: { params: { arguments: Record<string, unknown> } } }
  }
  return body.request.body.params.arguments
}

const isinChecksumOk = (isin: string): boolean => {
  const digits = [...isin.slice(0, 11)]
    .map((c) => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c))
    .join('')
  let sum = 0
  let dbl = true
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i])
    if (dbl) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    dbl = !dbl
  }
  return String((10 - (sum % 10)) % 10) === isin.slice(11)
}

let fake: FakeWealthfolio | undefined

afterEach(async () => {
  resetWealthfolioSession()
  await fake?.close()
  fake = undefined
})

async function bootSet(): Promise<ReturnType<typeof wealthfolioDb>> {
  fake = await startFakeWealthfolio({ modes: ['accounts-set'], pat: TEST_PAT })
  return wealthfolioDb(fake.url)
}

describe('the accounts-set fake serves each capture for its arguments', () => {
  it('get_accounts: default, and includeHidden and includeArchived', async () => {
    const ctx = await bootSet()
    const plain = await fetchAccountsRaw(ctx.db, ctx.tenantId)
    expect(plain.accounts.map((a) => a.name)).toEqual([
      'Synthetic Account A',
      'Synthetic Account B',
      'Synthetic Account D',
    ])
    const all = await fetchAccountsRaw(ctx.db, ctx.tenantId, { includeHidden: true, includeArchived: true })
    expect(all.accounts.map((a) => [a.name, a.isArchived])).toEqual([
      ['Synthetic Account A', false],
      ['Synthetic Account B', false],
      ['Synthetic Account D', false],
      ['Synthetic Account C', true],
    ])
  })

  it('get_holdings: one capture per account, viewMode table', async () => {
    const ctx = await bootSet()
    for (const key of ['A', 'B', 'C', 'D'] as const) {
      const got = await fetchHoldingsRaw(ctx.db, ctx.tenantId, ACCOUNT[key])
      const file = capture('get_holdings', `account-${key.toLowerCase()}`)
      expect(got.holdings.length).toBe((file['holdings'] as unknown[]).length)
      expect(got.holdings[0]?.assetId).toBe((file['holdings'] as { assetId: string }[])[0]?.assetId)
    }
  })

  it('get_cash_balances: all accounts and each account', async () => {
    const ctx = await bootSet()
    const all = await fetchCashBalancesRaw(ctx.db, ctx.tenantId)
    expect(all.accounts.map((a) => a.accountName)).toEqual([
      'Synthetic Account A',
      'Synthetic Account B',
      'Synthetic Account D',
    ])
    const onlyB = await fetchCashBalancesRaw(ctx.db, ctx.tenantId, ACCOUNT.B)
    expect(onlyB.accounts.map((a) => a.accountName)).toEqual(['Synthetic Account B'])
  })

  it('get_valuation_history: each window of each account', async () => {
    const ctx = await bootSet()
    for (const [key, variant] of [
      ['A', 'account-a-window-1'],
      ['A', 'account-a-window-2'],
      ['A', 'account-a-window-3'],
      ['A', 'account-a-window-4-before-first-activity'],
      ['B', 'account-b-window-1'],
      ['B', 'account-b-window-2-before-first-activity'],
      ['C', 'account-c-window-1'],
      ['C', 'account-c-window-2-before-first-activity'],
    ] as const) {
      const args = capturedArgs('get_valuation_history', variant)
      const got = await fetchValuationHistoryRaw(
        ctx.db,
        ctx.tenantId,
        ACCOUNT[key],
        args['startDate'] as string,
        args['endDate'] as string,
      )
      const file = capture('get_valuation_history', variant)
      expect(got.valuations.length).toBe((file['valuations'] as unknown[]).length)
    }
  })

  it('get_performance: account A ALL and 1Y, account B ALL, and all accounts ALL', async () => {
    const ctx = await bootSet()
    const cases = [
      [ACCOUNT.A, 'ALL', 'account-a-all'],
      [ACCOUNT.B, 'ALL', 'account-b-all'],
      [null, 'ALL', 'all-accounts-all'],
      [ACCOUNT.A, '1Y', 'account-a-1y'],
    ] as const
    for (const [accountId, period, variant] of cases) {
      const got = await fetchPerformanceRaw(ctx.db, ctx.tenantId, accountId, period)
      expect(got.periodEndDate).toBe(capture('get_performance', variant)['periodEndDate'])
    }
  })

  it('get_asset and get_asset_taxonomy_assignments: every asset in the dataset', async () => {
    const ctx = await bootSet()
    for (const [symbol, assetId] of Object.entries(ASSET)) {
      const asset = await fetchAssetRaw(ctx.db, ctx.tenantId, assetId)
      expect(asset.asset.symbol).toBe(symbol)
      const taxonomy = await fetchTaxonomyAssignmentsRaw(ctx.db, ctx.tenantId, assetId)
      expect(taxonomy.resolvedAsset.assetId).toBe(assetId)
    }
  })

  it('is not served in the default mode: the old fixtures still answer', async () => {
    fake = await startFakeWealthfolio({ pat: TEST_PAT })
    const ctx = wealthfolioDb(fake.url)
    const { accounts } = await fetchAccountsRaw(ctx.db, ctx.tenantId, { includeHidden: true, includeArchived: true })
    expect(accounts.map((a) => a.name)).toEqual(['Synthetic Brokerage', 'Synthetic Cash Account'])
  })
})

describe('the accounts-set captures agree with each other', () => {
  const holdingsOf = (key: 'A' | 'B' | 'C'): Record<string, unknown>[] =>
    (capture('get_holdings', `account-${key.toLowerCase()}`)['holdings'] as Record<string, unknown>[]).filter(
      (h) => h['instrumentType'] !== 'CASH',
    )

  it('asset ids and symbols agree across holdings, get_asset and taxonomy', () => {
    for (const key of ['A', 'B', 'C'] as const) {
      for (const row of holdingsOf(key)) {
        const symbol = row['symbol'] as keyof typeof ASSET
        expect(row['assetId']).toBe(ASSET[symbol])
        const asset = capture('get_asset', symbol.toLowerCase()) as {
          asset: { assetId: string; symbol: string }
        }
        expect(asset.asset.assetId).toBe(row['assetId'])
        expect(asset.asset.symbol).toBe(symbol)
        const taxonomy = capture('get_asset_taxonomy_assignments', symbol.toLowerCase()) as {
          resolvedAsset: { assetId: string; symbol: string }
        }
        expect(taxonomy.resolvedAsset.assetId).toBe(row['assetId'])
        expect(taxonomy.resolvedAsset.symbol).toBe(symbol)
      }
    }
  })

  it('ISINs agree with get_asset and are well formed, and the ISIN-less asset has none', () => {
    for (const [symbol, expected] of Object.entries(ISIN)) {
      const asset = capture('get_asset', symbol.toLowerCase()) as { asset: { isin?: string | null } }
      expect(asset.asset.isin ?? undefined).toBe(expected)
      if (expected !== undefined) {
        expect(expected).toMatch(/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/)
        expect(isinChecksumOk(expected)).toBe(true)
      }
    }
  })

  it('a multi-class asset splits 60/40 across two classes in the taxonomy', () => {
    const taxonomy = capture('get_asset_taxonomy_assignments', 'zzmixed') as {
      assignments: { taxonomyId: string; categoryId: string; weightBasisPoints: number }[]
    }
    const classes = taxonomy.assignments.filter((a) => a.taxonomyId === 'asset_classes')
    expect(classes.map((a) => [a.categoryId, a.weightBasisPoints])).toEqual([
      ['EQUITY', 6000],
      ['FIXED_INCOME', 4000],
    ])
  })

  it('an unclassified asset has no asset_classes assignment', () => {
    const taxonomy = capture('get_asset_taxonomy_assignments', 'zzuncls') as {
      assignments: { taxonomyId: string }[]
    }
    expect(taxonomy.assignments.filter((a) => a.taxonomyId === 'asset_classes')).toEqual([])
  })

  it('an asset held in two accounts has the same id in both', () => {
    const inA = holdingsOf('A').find((h) => h['symbol'] === 'ZZSHARE')
    const inB = holdingsOf('B').find((h) => h['symbol'] === 'ZZSHARE')
    expect(inA?.['assetId']).toBeDefined()
    expect(inA?.['assetId']).toBe(inB?.['assetId'])
  })

  it.each([
    ['A', 'account-a-window-1'],
    ['B', 'account-b-window-1'],
    ['C', 'account-c-window-1'],
  ] as const)('account %s: holdings plus cash match its valuation on the capture date', (key, variant) => {
    const holdings = capture('get_holdings', `account-${key.toLowerCase()}`) as { holdings: Record<string, unknown>[] }
    const securities = holdings.holdings.filter((h) => h['instrumentType'] !== 'CASH')
    const securitiesTotal = securities.reduce((sum, h) => sum + (h['marketValueBase'] as number), 0)
    const cash = (capture('get_cash_balances', `account-${key.toLowerCase()}`) as {
      accounts: { totalBaseCurrency: number }[]
    }).accounts[0]?.totalBaseCurrency as number
    const valuation = capture('get_valuation_history', variant) as {
      valuations: { date: string; totalValue: number }[]
    }
    const onCaptureDate = valuation.valuations.find((v) => v.date === CAPTURE_DATE)
    expect(onCaptureDate).toBeDefined()
    expect(securitiesTotal + cash).toBeCloseTo(onCaptureDate?.totalValue ?? Number.NaN, 2)
  })

  it('the negative cash in account B is inside its base-currency total', () => {
    const cash = capture('get_cash_balances', 'account-b') as {
      accounts: { balances: { currency: string; amount: number }[]; totalBaseCurrency: number }[]
    }
    const row = cash.accounts[0]
    expect(row?.balances).toEqual([{ currency: 'USD', amount: -1089.58 }])
    expect(row?.totalBaseCurrency).toBeLessThan(0)
  })

  it('every valuation window is contiguous with its neighbour and at most 400 days', () => {
    const day = (iso: string): number => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000)
    for (const key of ['A', 'B', 'C'] as const) {
      const windows = readdirSync(FIXTURES)
        .filter((f) => f.startsWith(`mcp-tools-call-get_valuation_history-accounts-set-account-${key.toLowerCase()}-`))
        .map((f) => {
          const args = capturedArgs('get_valuation_history', f.replace(/^mcp-tools-call-get_valuation_history-accounts-set-/, '').replace(/\.json$/, ''))
          return [args['startDate'] as string, args['endDate'] as string] as const
        })
        .sort(([a], [b]) => (a < b ? -1 : 1))
      expect(windows.length).toBeGreaterThan(0)
      for (const [start, end] of windows) {
        expect(day(end) - day(start) + 1).toBeLessThanOrEqual(HISTORY_MAX_DAYS)
      }
      // Sorted oldest first: each window starts the day after the previous one ends.
      for (let i = 1; i < windows.length; i++) {
        const [, prevEnd] = windows[i - 1] ?? ['', '']
        const [start] = windows[i] ?? ['', '']
        expect(day(start)).toBe(day(prevEnd) + 1)
      }
      // The newest window ends on the capture date.
      expect(windows.at(-1)?.[1]).toBe(CAPTURE_DATE)
    }
  })

  it('account A history spans more than 800 days, and the straddling window starts at the first activity', () => {
    const straddle = capture('get_valuation_history', 'account-a-window-3') as { valuations: { date: string }[] }
    const firstActivity = straddle.valuations[0]?.date ?? ''
    expect(firstActivity).toBe('2024-08-01')
    const days = Math.round((Date.parse(`${CAPTURE_DATE}T00:00:00Z`) - Date.parse(`${firstActivity}T00:00:00Z`)) / 86400000)
    expect(days + 1).toBeGreaterThan(2 * HISTORY_MAX_DAYS)
  })

  it('the capped holdings answer for account D is 100 rows with truncated true', () => {
    const capped = capture('get_holdings', 'account-d') as {
      holdings: unknown[]
      truncated: boolean
      originalCount: number
    }
    expect(capped.holdings).toHaveLength(HOLDINGS_CAP)
    expect(capped.truncated).toBe(true)
    expect(capped.originalCount).toBeGreaterThan(HOLDINGS_CAP)
  })

  it('the capped answer is recognised as capped by the client', async () => {
    const ctx = await bootSet()
    const got = await fetchHoldingsRaw(ctx.db, ctx.tenantId, ACCOUNT.D)
    expect(got.holdings).toHaveLength(HOLDINGS_CAP)
    expect(isHoldingsCapped(got)).toBe(true)
  })
})
