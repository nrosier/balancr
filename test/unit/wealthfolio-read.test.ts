/**
 * The Wealthfolio readers against the fake server in `accounts-set` mode (#657, PR-4C).
 *
 * The dataset is the synthetic one in `test/fixtures/wealthfolio/README.md`: A and B are
 * included, C is archived, D is included but holds 105 positions, so its `get_holdings` answer
 * is capped. The fake clock is 2026-12-02, the capture date.
 *
 * Account D makes every portfolio-wide read on this dataset throw (a capped answer is refused),
 * so the success paths that need several accounts run with D left out of the `get_accounts`
 * answer (`flags.dropD`). That is the only thing the flags change; the requests still reach the
 * fake and are counted from there. Portfolio-wide TWR omission is tested at mapper level
 * (`wealthfolio-map.test.ts`), not here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const flags = vi.hoisted(() => ({
  dropD: false,
  /** Lists the accounts in reverse order, so B (the younger account) comes before A. */
  reverseAccounts: false,
  scopeSwap: false,
  emptyHistory: false,
  /** When set, every `get_performance` answer reports this `periodStartDate`. */
  shiftPerformanceStart: null as string | null,
  /** When set, window 1 (the one ending today) of this account's history comes back empty. */
  emptyFirstWindowFor: null as string | null,
  /** When set, the details mapper's warnings are replaced by this many synthetic sentences. */
  syntheticWarnings: 0,
  warns: [] as unknown[][],
}))

vi.mock('../../src/logger.ts', () => {
  const make = (): Record<string, unknown> => ({
    debug: () => undefined,
    info: () => undefined,
    error: () => undefined,
    trace: () => undefined,
    fatal: () => undefined,
    warn: (...args: unknown[]) => {
      flags.warns.push(args)
    },
    child: () => make(),
  })
  return { logger: make() }
})

const D_ID = '00000000-0000-4000-8000-000000000204'

vi.mock('../../src/adapters/wealthfolio/client.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/adapters/wealthfolio/client.ts')>()
  return {
    ...real,
    fetchAccountsRaw: async (...args: Parameters<typeof real.fetchAccountsRaw>) => {
      const answer = await real.fetchAccountsRaw(...args)
      let accounts = flags.dropD ? answer.accounts.filter((a) => a.id !== D_ID) : answer.accounts
      if (flags.reverseAccounts) accounts = [...accounts].reverse()
      return { ...answer, accounts }
    },
    fetchHoldingsRaw: async (...args: Parameters<typeof real.fetchHoldingsRaw>) => {
      const answer = await real.fetchHoldingsRaw(...args)
      return flags.scopeSwap ? { ...answer, accountScope: 'someone-else' } : answer
    },
    fetchValuationHistoryRaw: async (...args: Parameters<typeof real.fetchValuationHistoryRaw>) => {
      const answer = await real.fetchValuationHistoryRaw(...args)
      const [, , accountId, , endDate] = args
      const emptyFirst = flags.emptyFirstWindowFor === accountId && endDate === '2026-12-02'
      return flags.emptyHistory || emptyFirst ? { ...answer, valuations: [] } : answer
    },
    fetchPerformanceRaw: async (...args: Parameters<typeof real.fetchPerformanceRaw>) => {
      const answer = await real.fetchPerformanceRaw(...args)
      return flags.shiftPerformanceStart === null
        ? answer
        : { ...answer, periodStartDate: flags.shiftPerformanceStart }
    },
  }
})

// A spy over the real details mapper: only the warning list is replaced, and only when asked.
vi.mock('../../src/adapters/wealthfolio/map.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/adapters/wealthfolio/map.ts')>()
  return {
    ...real,
    mapPortfolioDetails: (...args: Parameters<typeof real.mapPortfolioDetails>) => {
      const mapped = real.mapPortfolioDetails(...args)
      if (flags.syntheticWarnings === 0) return mapped
      const warnings = Array.from({ length: flags.syntheticWarnings }, (_, i) => `synthetic warning ${i + 1}`)
      return { ...mapped, warnings }
    },
  }
})

import { startFakeWealthfolio, type FakeWealthfolio } from '../../scripts/fake-backend/wealthfolio-server.ts'
import { resetWealthfolioSession } from '../../src/adapters/wealthfolio/client.ts'
import { fetchAccounts, fetchPortfolioDetails, fetchPortfolioPerformance } from '../../src/adapters/wealthfolio/read.ts'
import { WealthfolioError } from '../../src/adapters/wealthfolio/types.ts'
import { toHoldingSnapshots } from '../../src/domain/portfolio/snapshot.ts'
import { TEST_PAT, wealthfolioDb } from '../helpers/wealthfolio.ts'

const A = '00000000-0000-4000-8000-000000000201'
const B = '00000000-0000-4000-8000-000000000202'
const C = '00000000-0000-4000-8000-000000000203'
const D = D_ID

let fake: FakeWealthfolio
let ctx: ReturnType<typeof wealthfolioDb>

const TODAY = new Date('2026-12-02T12:00:00Z')

beforeEach(async () => {
  flags.dropD = false
  flags.reverseAccounts = false
  flags.scopeSwap = false
  flags.emptyHistory = false
  flags.shiftPerformanceStart = null
  flags.emptyFirstWindowFor = null
  flags.syntheticWarnings = 0
  flags.warns.length = 0
  resetWealthfolioSession()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(TODAY)
  fake = await startFakeWealthfolio({ modes: ['accounts-set'], pat: TEST_PAT, port: 0 })
  ctx = wealthfolioDb(fake.url)
})

afterEach(async () => {
  vi.useRealTimers()
  resetWealthfolioSession()
  await fake.close()
})

const toolCalls = (tool?: string) =>
  fake.requests.filter((r) => r.method === 'POST' && r.rpcMethod === 'tools/call' && (tool === undefined || r.tool === tool))
const argsOf = (tool: string): Record<string, unknown>[] => toolCalls(tool).map((r) => r.args as Record<string, unknown>)
const toolCount = (): Record<string, number> => {
  const counts: Record<string, number> = {}
  for (const r of toolCalls()) counts[r.tool ?? '?'] = (counts[r.tool ?? '?'] ?? 0) + 1
  return counts
}

async function failure(run: () => Promise<unknown>): Promise<WealthfolioError> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(WealthfolioError)
    return error as WealthfolioError
  }
  throw new Error('expected the read to throw')
}

describe('holdings, assets, classes and cash', () => {
  it('reads holdings once per included account, never for the archived one or for all accounts', async () => {
    flags.dropD = true
    await fetchPortfolioDetails(ctx.db, ctx.tenantId)
    expect(argsOf('get_holdings')).toEqual([
      { accountId: A, viewMode: 'table' },
      { accountId: B, viewMode: 'table' },
    ])
    expect(JSON.stringify(argsOf('get_holdings'))).not.toContain(C)
  })

  it('asks for archived and hidden accounts so the exclusion check can see them', async () => {
    flags.dropD = true
    await fetchPortfolioDetails(ctx.db, ctx.tenantId)
    expect(argsOf('get_accounts')).toEqual([{ includeHidden: true, includeArchived: true }])
  })

  it('reads each distinct asset once per run, and again on the next run', async () => {
    flags.dropD = true
    await fetchPortfolioDetails(ctx.db, ctx.tenantId)
    const firstAssets = argsOf('get_asset').map((a) => a['assetId'])
    const firstClasses = argsOf('get_asset_taxonomy_assignments').map((a) => a['assetQuery'])
    // ZZSHARE is held in A and B under one asset id: six distinct assets, six calls each.
    expect(new Set(firstAssets).size).toBe(6)
    expect(firstAssets).toHaveLength(6)
    expect(firstClasses).toHaveLength(6)
    expect(new Set(firstClasses)).toEqual(new Set(firstAssets))

    await fetchPortfolioDetails(ctx.db, ctx.tenantId)
    expect(argsOf('get_asset')).toHaveLength(12)
    expect(argsOf('get_asset_taxonomy_assignments')).toHaveLength(12)
  })

  it('makes one unfiltered cash call and a fixed number of calls per run', async () => {
    flags.dropD = true
    await fetchPortfolioDetails(ctx.db, ctx.tenantId)
    expect(argsOf('get_cash_balances')).toEqual([{}])
    expect(toolCount()).toEqual({
      get_accounts: 1,
      get_holdings: 2,
      get_asset: 6,
      get_asset_taxonomy_assignments: 6,
      get_cash_balances: 1,
    })
  })

  it('refuses a capped account before any per-asset call', async () => {
    const error = await failure(() => fetchPortfolioDetails(ctx.db, ctx.tenantId))
    expect(error.kind).toBe('shape')
    expect(error.message).not.toContain(D)
    expect(toolCalls('get_holdings').map((r) => (r.args as { accountId: string }).accountId)).toEqual([A, B, D])
    expect(toolCalls('get_asset')).toHaveLength(0)
    expect(toolCalls('get_asset_taxonomy_assignments')).toHaveLength(0)
    expect(toolCalls('get_cash_balances')).toHaveLength(0)
  })

  it('refuses an answer whose accountScope is not the account asked for, before any per-asset call', async () => {
    flags.dropD = true
    flags.scopeSwap = true
    const error = await failure(() => fetchPortfolioDetails(ctx.db, ctx.tenantId))
    expect(error.kind).toBe('shape')
    expect(toolCalls('get_asset')).toHaveLength(0)
  })

  it('maps an ISIN-less asset and a split-class asset held in two accounts to the expected snapshot rows', async () => {
    flags.dropD = true
    const details = await fetchPortfolioDetails(ctx.db, ctx.tenantId)
    const rows = new Map(toHoldingSnapshots('2026-12-02', details, 'EUR').map((row) => [row.instrument, row]))

    // ZZNOISIN (B): no ISIN, so the symbol is the instrument key.
    const noIsin = rows.get('ZZNOISIN')
    expect(noIsin).toMatchObject({
      symbol: 'ZZNOISIN',
      isin: null,
      quantity: '18',
      priceCents: 3018,
      priceCurrency: 'USD',
      valueCents: 49435,
      assetClass: 'EQUITY',
    })

    // ZZSHARE (A and B, one asset id, one ISIN): merged into one position, 19 + 14 units.
    const share = rows.get('ZZ0000005056')
    expect(share).toMatchObject({
      symbol: 'ZZSHARE',
      isin: 'ZZ0000005056',
      quantity: '33',
      priceCents: 5826,
      priceCurrency: 'USD',
      valueCents: 100732 + 74223,
      assetClass: 'EQUITY',
    })

    // ZZMIXED (A): EQUITY 6000 and FIXED_INCOME 4000 basis points. The cents add up exactly.
    const mixedMain = rows.get('ZZ0000003036')
    const mixedRest = rows.get('ZZMIXED#FIXED_INCOME')
    expect(mixedMain).toMatchObject({ assetClass: 'EQUITY', quantity: '24' })
    expect(mixedRest).toMatchObject({ assetClass: 'FIXED_INCOME', quantity: '0', isin: null })
    expect((mixedMain?.valueCents ?? 0) + (mixedRest?.valueCents ?? 0)).toBe(98496)
    expect(mixedMain?.valueCents).toBe(59098)

    // One cash row for each included account with cash.
    expect(rows.get(`CASH:${A}`)?.assetClass).toBe('LIQUIDITY')
    expect(rows.get(`CASH:${B}`)?.assetClass).toBe('LIQUIDITY')
    expect(rows.has(`CASH:${C}`)).toBe(false)
  })

  it('reads accounts with the same per-account holdings and reports the exclusion once', async () => {
    flags.dropD = true
    const { accounts } = await fetchAccounts(ctx.db, ctx.tenantId)
    expect(accounts.map((a) => a.id)).toEqual([A, B])
    expect(accounts.map((a) => a.valueInBaseCurrency)).toEqual([13521.39, 245.06])
    expect(argsOf('get_holdings').map((a) => a['accountId'])).toEqual([A, B])
    expect(flags.warns).toHaveLength(1)
  })
})

describe('history windows and the first activity date', () => {
  it('walks 400-day windows back from today and stops at the first empty one', async () => {
    await fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, A)
    expect(argsOf('get_valuation_history')).toEqual([
      { accountId: A, startDate: '2025-10-29', endDate: '2026-12-02' },
      { accountId: A, startDate: '2024-09-24', endDate: '2025-10-28' },
      { accountId: A, startDate: '2023-08-21', endDate: '2024-09-23' },
      { accountId: A, startDate: '2022-07-17', endDate: '2023-08-20' },
    ])
    // Contiguous and without overlap: each window starts the day after the next one ends.
    const windows = argsOf('get_valuation_history') as { startDate: string; endDate: string }[]
    for (let i = 0; i + 1 < windows.length; i++) {
      const next = Date.parse(`${windows[i + 1]!.endDate}T00:00:00Z`) + 86_400_000
      expect(new Date(next).toISOString().slice(0, 10)).toBe(windows[i]!.startDate)
    }
    for (const w of windows) {
      const days = (Date.parse(`${w.endDate}T00:00:00Z`) - Date.parse(`${w.startDate}T00:00:00Z`)) / 86_400_000 + 1
      expect(days).toBe(400)
    }
  })

  it('stops after the first empty window for a younger account, reading nothing more', async () => {
    await fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, B)
    expect(argsOf('get_valuation_history')).toEqual([
      { accountId: B, startDate: '2025-10-29', endDate: '2026-12-02' },
      { accountId: B, startDate: '2024-09-24', endDate: '2025-10-28' },
    ])
  })

  it('throws when a window would start before 1970-01-01, without calling the tool', async () => {
    vi.setSystemTime(new Date('1970-02-01T12:00:00Z'))
    const error = await failure(() => fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, A))
    expect(error.kind).toBe('shape')
    expect(toolCalls('get_valuation_history')).toHaveLength(0)
    expect(toolCalls('get_performance')).toHaveLength(0)
  })

  it("uses the account's own earliest window date as the first activity for max", async () => {
    // A starts 2024-08-01 and B starts 2025-11-15; each answer's period starts on that date.
    const a = await fetchPortfolioPerformance(ctx.db, ctx.tenantId, 'max', A)
    const b = await fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, B)
    expect(a.chart[0]?.date).toBe('2024-08-01')
    expect(b.chart[0]?.date).toBe('2025-11-15')
    expect(a.performance?.netPerformancePercentage).toBe(0.09829589)
    expect(b.performance?.netPerformancePercentage).toBe(0.42528204)
  })

  it('refuses max when the answer starts after the first activity read from history', async () => {
    flags.shiftPerformanceStart = '2025-01-01'
    const error = await failure(() => fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, A))
    expect(error.kind).toBe('shape')
  })

  // The derived first-activity date has no accessor; it is observed through the mapper's check
  // that the answer's `periodStartDate` is on or before it.
  describe.each([
    { name: 'account A', accountId: A, dropD: false, reverse: false, first: '2024-08-01', before: '2024-07-31', after: '2024-08-02' },
    { name: 'account B', accountId: B, dropD: false, reverse: false, first: '2025-11-15', before: '2025-11-14', after: '2025-11-16' },
    // The minimum across A and B. Listed B first, so the first account's own date (B's,
    // 2025-11-15) is not the answer either.
    { name: 'the portfolio (minimum across A and B)', accountId: undefined, dropD: true, reverse: false, first: '2024-08-01', before: '2024-07-31', after: '2024-08-02' },
    { name: 'the portfolio listed B first (still the minimum)', accountId: undefined, dropD: true, reverse: true, first: '2024-08-01', before: '2024-07-31', after: '2024-08-02' },
  ])('first activity date of $name', ({ accountId, dropD, reverse, first, before, after }) => {
    const read = () => fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, accountId)

    it('refuses an answer that starts one day after it', async () => {
      flags.dropD = dropD
      flags.reverseAccounts = reverse
      flags.shiftPerformanceStart = after
      const error = await failure(read)
      expect(error.kind).toBe('shape')
      expect(error.message).toContain('starts after the first activity date')
    })

    it.each([
      ['on', first],
      ['one day before', before],
    ])('accepts an answer that starts %s it', async (_label, start) => {
      flags.dropD = dropD
      flags.reverseAccounts = reverse
      flags.shiftPerformanceStart = start
      await expect(read()).resolves.toHaveProperty('chart')
    })
  })

  it('never invents a first activity date: with no history, max is refused', async () => {
    flags.emptyHistory = true
    const error = await failure(() => fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, A))
    expect(error.kind).toBe('refused')
  })
})

describe('the history walk assumption', () => {
  // Accepted assumption (decision of 2026-12-02): the walk stops at the first empty window, so
  // a mid-history gap of more than 400 days hides everything older. To be confirmed on the
  // owner's real instance.
  it('accepted assumption: an empty window 1 ends the walk even when window 2 has data, so no history is read', async () => {
    flags.emptyFirstWindowFor = A
    const error = await failure(() => fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, A))
    // No history means no first activity date, so there is no chart to return: max is refused.
    expect(error.kind).toBe('refused')
    // Window 2 is never requested, although the fake would have answered it with data.
    expect(argsOf('get_valuation_history')).toEqual([
      { accountId: A, startDate: '2025-10-29', endDate: '2026-12-02' },
    ])
  })
})

describe('performance', () => {
  it('reads the portfolio without an account id: the stitched sum of A and B, and no TWR', async () => {
    flags.dropD = true
    const out = await fetchPortfolioPerformance(ctx.db, ctx.tenantId)

    expect(toolCount()).toEqual({
      get_accounts: 1,
      get_holdings: 2,
      get_valuation_history: 6,
      get_performance: 1,
    })
    expect(argsOf('get_holdings').map((a) => a['accountId'])).toEqual([A, B])
    expect(argsOf('get_performance')).toEqual([{ period: 'ALL' }])

    // The union of dates starts at A's first activity and ends today.
    expect(out.chart).toHaveLength(854)
    expect(out.chart[0]?.date).toBe('2024-08-01')
    expect(out.chart.at(-1)?.date).toBe('2026-12-02')
    expect(out.performance).toBeUndefined()

    // One log line, with the omission sentence once, and no id, name or amount in it.
    expect(flags.warns).toHaveLength(1)
    const logged = flags.warns[0] as [{ operation: string; count: number; warnings: string[] }, string]
    expect(logged[0].warnings.filter((w) => w.startsWith('TWR omitted: an account is excluded'))).toHaveLength(1)
    const text = JSON.stringify(flags.warns[0])
    expect(text).not.toMatch(/0{8}-0{4}-4000/)
    expect(text).not.toContain('Synthetic')
    expect(text).not.toMatch(/\d+\.\d{2}/)
  })

  it("passes each account's own holdings answer, so the series is that account's and only its", async () => {
    const a = await fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, A)
    const b = await fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, B)
    expect(a.chart).toHaveLength(854)
    expect(a.chart[0]).toEqual({ date: '2024-08-01', value: 1500 })
    expect(a.chart.at(-1)).toEqual({ date: '2026-12-02', value: 13521.38 })
    expect(b.chart).toHaveLength(383)
    expect(b.chart.at(-1)).toEqual({ date: '2026-12-02', value: 245.06 })
    // One holdings call per run, for the account asked for.
    expect(argsOf('get_holdings')).toEqual([
      { accountId: A, viewMode: 'table' },
      { accountId: B, viewMode: 'table' },
    ])
    expect(argsOf('get_performance')).toEqual([
      { accountId: A, period: 'ALL' },
      { accountId: B, period: 'ALL' },
    ])
  })

  it('makes a fixed number of calls for one account', async () => {
    await fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, A)
    expect(toolCount()).toEqual({
      get_accounts: 1,
      get_holdings: 1,
      get_valuation_history: 4,
      get_performance: 1,
    })
  })

  it('throws kind shape, with no id, for an account that is not included', async () => {
    for (const id of [C, '00000000-0000-4000-8000-0000000009ff']) {
      const error = await failure(() => fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, id))
      expect(error.kind).toBe('shape')
      expect(error.message).not.toContain(id)
    }
    expect(toolCalls('get_holdings')).toHaveLength(0)
    expect(toolCalls('get_valuation_history')).toHaveLength(0)
    expect(toolCalls('get_performance')).toHaveLength(0)
  })

  it('refuses an unsupported range before any tool call', async () => {
    for (const range of ['1Y', '1d', '5y', 'ytd', '']) {
      const error = await failure(() => fetchPortfolioPerformance(ctx.db, ctx.tenantId, range, A))
      expect(error.kind).toBe('refused')
      expect(error.message).toContain('only the full history (range max, or no range) is read from Wealthfolio')
      expect(error.message).not.toContain(range === '' ? '\u0000' : range)
    }
    expect(fake.requests).toHaveLength(0)
  })

  it('refuses the 100-row account on a per-account read, before any history call', async () => {
    const error = await failure(() => fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, D))
    expect(error.kind).toBe('shape')
    expect(error.message).not.toContain(D)
    expect(argsOf('get_holdings')).toEqual([{ accountId: D, viewMode: 'table' }])
    expect(toolCalls('get_valuation_history')).toHaveLength(0)
    expect(toolCalls('get_performance')).toHaveLength(0)
  })
})

describe('warnings', () => {
  it('logs a run once at warn, with fixed sentences and no ids, names or amounts', async () => {
    flags.dropD = true
    await fetchPortfolioDetails(ctx.db, ctx.tenantId)
    expect(flags.warns).toHaveLength(1)
    const logged = JSON.stringify(flags.warns[0])
    expect(logged).toContain('unclassified')
    expect(logged).not.toMatch(/0{8}-0{4}-4000/)
    expect(logged).not.toContain('Synthetic')
    expect(logged).not.toContain(TEST_PAT)
    expect(logged).not.toMatch(/\d+\.\d{2}/)
  })

  it('caps the logged sentences at 20 and records the real count', async () => {
    // Built with a spy over the real details mapper (see the mock above): it keeps the real
    // result and replaces only the warning list with 25 fixed synthetic sentences.
    flags.dropD = true
    flags.syntheticWarnings = 25
    await fetchPortfolioDetails(ctx.db, ctx.tenantId)
    expect(flags.warns).toHaveLength(1)
    const [fields] = flags.warns[0] as [{ count: number; warnings: string[] }]
    expect(fields.count).toBe(25)
    expect(fields.warnings).toHaveLength(20)
    expect(fields.warnings[19]).toBe('synthetic warning 20')
  })

  it('logs nothing when there is nothing to say', async () => {
    await fetchPortfolioPerformance(ctx.db, ctx.tenantId, undefined, A)
    expect(flags.warns).toHaveLength(0)
  })
})
