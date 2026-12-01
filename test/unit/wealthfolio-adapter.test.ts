/**
 * The Wealthfolio MCP adapter against the fake server (#657).
 *
 * The fake replays the committed synthetic captures, so what is asserted here is what a
 * real 3.13.1 instance said, plus the failures the captures cannot show (an expired
 * session, a server that refuses the sessionless dialect, a hung connection).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  startFakeWealthfolio,
  type FakeMode,
  type FakeWealthfolio,
} from '../../scripts/fake-backend/wealthfolio-server.ts'
import {
  fetchAccountsRaw,
  fetchAllocationRaw,
  fetchAssetRaw,
  fetchCashBalancesRaw,
  fetchHealth,
  fetchHoldingsRaw,
  fetchPerformanceRaw,
  fetchTaxonomyAssignmentsRaw,
  fetchValuationHistoryRaw,
  isHistoryTruncated,
  isHoldingsCapped,
  listTools,
  resetWealthfolioSession,
  wealthfolioProtocolMode,
} from '../../src/adapters/wealthfolio/client.ts'
import { probeWealthfolio, writableTools } from '../../src/adapters/wealthfolio/probe.ts'
import { WealthfolioError } from '../../src/adapters/wealthfolio/types.ts'
import { config } from '../../src/config.ts'
import { TEST_PAT, wealthfolioDb } from '../helpers/wealthfolio.ts'

let fake: FakeWealthfolio | undefined
let ctx: ReturnType<typeof wealthfolioDb>

async function boot(...modes: FakeMode[]): Promise<FakeWealthfolio> {
  fake = await startFakeWealthfolio({ modes, pat: TEST_PAT })
  ctx = wealthfolioDb(fake.url)
  return fake
}

const server = (): FakeWealthfolio => {
  if (fake === undefined) throw new Error('boot() first')
  return fake
}
const calls = (): ReturnType<() => FakeWealthfolio['requests']> =>
  server().requests.filter((r) => r.method === 'POST')

const SECURITIES_ACCOUNT = '00000000-0000-4000-8000-000000000003'

beforeEach(() => {
  resetWealthfolioSession()
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetWealthfolioSession()
  await fake?.close()
  fake = undefined
})

describe('reply framing and unwrapping', () => {
  it.each([['sse'], ['json']] as const)('reads a %s reply', async (mode) => {
    await boot(mode)
    const { accounts } = await fetchAccountsRaw(ctx.db, ctx.tenantId)
    expect(accounts.map((a) => a.name)).toEqual(['Synthetic Brokerage', 'Synthetic Cash Account'])
  })

  it('falls back to the double-encoded content text when there is no structuredContent', async () => {
    await boot('text-only')
    const { accounts } = await fetchAccountsRaw(ctx.db, ctx.tenantId)
    expect(accounts).toHaveLength(2)
    expect(accounts[0]?.accountType).toBe('SECURITIES')
  })

  it('prefers structuredContent when both are present', async () => {
    await boot()
    const { accounts } = await fetchAccountsRaw(ctx.db, ctx.tenantId)
    expect(accounts[1]?.accountType).toBe('CASH')
  })

  it('takes the message whose id matches, ignoring other events in the stream', async () => {
    await boot()
    const real = globalThis.fetch
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const response = await real(input, init)
      const text = await response.text()
      const stray = `data: ${JSON.stringify({ jsonrpc: '2.0', id: 99999, result: { structuredContent: { accounts: [] } } })}\n\n`
      return new Response(stray + text, { status: response.status, headers: response.headers })
    })
    const { accounts } = await fetchAccountsRaw(ctx.db, ctx.tenantId)
    expect(accounts).toHaveLength(2)
  })
})

describe('protocol: sessionless first', () => {
  it('works without any initialize or session header', async () => {
    await boot()
    await fetchAccountsRaw(ctx.db, ctx.tenantId)
    await fetchCashBalancesRaw(ctx.db, ctx.tenantId)

    expect(calls().map((r) => r.rpcMethod)).toEqual(['tools/call', 'tools/call'])
    for (const request of calls()) {
      expect(request.headers['mcp-session-id']).toBeUndefined()
      expect(request.headers['mcp-protocol-version']).toBe('2026-07-28')
      expect(request.headers['mcp-method']).toBe('tools/call')
      expect(request.headers['mcp-name']).toBe(request.tool)
      expect(request.headers['authorization']).toBe(`Bearer ${TEST_PAT}`)
      expect(request.headers['accept']).toBe('application/json, text/event-stream')
    }
    expect(wealthfolioProtocolMode(ctx.tenantId)).toBe('sessionless')
  })

  it('puts the protocol version in _meta, as the captures do', async () => {
    await boot()
    let sent: unknown
    const real = globalThis.fetch
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body))
      return real(input, init)
    })
    await fetchAccountsRaw(ctx.db, ctx.tenantId)
    expect(sent).toMatchObject({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'get_accounts',
        arguments: {},
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      },
    })
  })
})

describe('protocol: fallback to the 2025-03-26 session', () => {
  it('falls back when the server rejects the sessionless call, then reuses the session', async () => {
    await boot('session-required')
    await fetchAccountsRaw(ctx.db, ctx.tenantId)
    await fetchCashBalancesRaw(ctx.db, ctx.tenantId)
    await fetchHoldingsRaw(ctx.db, ctx.tenantId, SECURITIES_ACCOUNT)

    // One rejected sessionless try, one handshake, then the three calls on the session.
    expect(calls().map((r) => r.rpcMethod)).toEqual([
      'tools/call', // rejected, no session
      'initialize',
      'notifications/initialized',
      'tools/call',
      'tools/call',
      'tools/call',
    ])
    const sessionCalls = calls().filter((r) => r.rpcMethod === 'tools/call').slice(1)
    const ids = new Set(sessionCalls.map((r) => r.headers['mcp-session-id']))
    expect(ids.size).toBe(1)
    expect([...ids][0]).toMatch(/^[0-9a-f-]{36}$/)
    for (const r of sessionCalls) expect(r.headers['mcp-protocol-version']).toBe('2025-03-26')
    expect(wealthfolioProtocolMode(ctx.tenantId)).toBe('session')
  })

  it('does not treat a wrong token as a protocol mismatch', async () => {
    await boot('session-required')
    server().setModes(['session-required', 'bad-pat'])
    await expect(fetchAccountsRaw(ctx.db, ctx.tenantId)).rejects.toMatchObject({ kind: 'auth', status: 401 })
    // No handshake was attempted: a 401 is not a rejection of the dialect. The second
    // call is the one allowed retry, and it is sessionless like the first.
    expect(calls().map((r) => r.rpcMethod)).toEqual(['tools/call', 'tools/call'])
    expect(calls().every((r) => r.headers['mcp-session-id'] === undefined)).toBe(true)
  })

  it('does not downgrade on a server error', async () => {
    await boot()
    server().failNext(503)
    await expect(fetchAccountsRaw(ctx.db, ctx.tenantId)).rejects.toMatchObject({ kind: 'http', status: 503 })
    expect(calls().map((r) => r.rpcMethod)).toEqual(['tools/call'])
    expect(wealthfolioProtocolMode(ctx.tenantId)).toBeNull()
  })
})

describe('an expired session or token', () => {
  it('re-initialises exactly once on an unknown session, then succeeds', async () => {
    await boot('session-required')
    await fetchAccountsRaw(ctx.db, ctx.tenantId)
    const before = calls().filter((r) => r.rpcMethod === 'initialize').length

    server().expireSessions()
    await fetchAccountsRaw(ctx.db, ctx.tenantId)

    expect(calls().filter((r) => r.rpcMethod === 'initialize').length).toBe(before + 1)
  })

  it('stops after one retry when the token keeps being refused', async () => {
    await boot()
    await fetchAccountsRaw(ctx.db, ctx.tenantId)
    const before = calls().length

    server().setModes(['bad-pat'])
    await expect(fetchAccountsRaw(ctx.db, ctx.tenantId)).rejects.toMatchObject({ kind: 'auth', status: 401 })

    // The refused call plus exactly one retry, and nothing more.
    expect(calls().length - before).toBe(2)
  })

  it('stops after one retry when the session is gone and re-initialising does not help', async () => {
    await boot('session-required')
    await fetchAccountsRaw(ctx.db, ctx.tenantId)
    server().failNext(404, 100)
    const before = calls().length
    await expect(fetchAccountsRaw(ctx.db, ctx.tenantId)).rejects.toBeInstanceOf(WealthfolioError)
    // First attempt, then one re-initialise cycle (initialise, which is itself refused).
    expect(calls().length - before).toBeLessThanOrEqual(4)
  })

  it('clears the session when the host or the token changes', async () => {
    await boot('session-required')
    await fetchAccountsRaw(ctx.db, ctx.tenantId)
    const initialises = (): number => calls().filter((r) => r.rpcMethod === 'initialize').length
    expect(initialises()).toBe(1)

    await fetchAccountsRaw(ctx.db, ctx.tenantId)
    expect(initialises()).toBe(1)

    const { pointTenantAt } = await import('../helpers/wealthfolio.ts')
    pointTenantAt(ctx.db, ctx.tenantId, server().url, TEST_PAT)
    await fetchAccountsRaw(ctx.db, ctx.tenantId)
    expect(initialises()).toBe(1) // same host and token: same fingerprint, same session

    const second = await startFakeWealthfolio({ modes: ['session-required'], pat: 'wfp_OTHER_0000' })
    try {
      pointTenantAt(ctx.db, ctx.tenantId, second.url, 'wfp_OTHER_0000')
      await fetchAccountsRaw(ctx.db, ctx.tenantId)
      // A different host and token: a fresh handshake against the new server.
      expect(second.requests.filter((r) => r.rpcMethod === 'initialize')).toHaveLength(1)
    } finally {
      await second.close()
    }
  })

  it('resetWealthfolioSession forgets one tenant or all', async () => {
    await boot()
    await fetchAccountsRaw(ctx.db, ctx.tenantId)
    expect(wealthfolioProtocolMode(ctx.tenantId)).toBe('sessionless')
    resetWealthfolioSession('some-other-tenant')
    expect(wealthfolioProtocolMode(ctx.tenantId)).toBe('sessionless')
    resetWealthfolioSession(ctx.tenantId)
    expect(wealthfolioProtocolMode(ctx.tenantId)).toBeNull()
  })
})

describe('the typed reads', () => {
  it('reads every one of the eight tools', async () => {
    await boot()
    const { db, tenantId } = ctx

    const accounts = await fetchAccountsRaw(db, tenantId, { includeHidden: true, includeArchived: true })
    expect(accounts.accounts).toHaveLength(2)

    const holdings = await fetchHoldingsRaw(db, tenantId, SECURITIES_ACCOUNT)
    expect(holdings.holdings.length).toBeGreaterThan(0)
    expect(holdings.holdings[0]?.marketValueBase).toEqual(expect.any(Number))

    const asset = await fetchAssetRaw(db, tenantId, '00000000-0000-4000-8000-000000000005')
    expect(asset.asset.isin).toBe('ZZ00000000036')

    const allocation = await fetchAllocationRaw(db, tenantId)
    expect(allocation.allocations?.map((a) => a.categoryId)).toEqual(expect.arrayContaining(['EQUITY', 'CASH']))

    const taxonomy = await fetchTaxonomyAssignmentsRaw(db, tenantId, 'ZZ00000000077')
    expect(taxonomy.assignments.filter((a) => a.taxonomyId === 'asset_classes')).toHaveLength(2)

    const cash = await fetchCashBalancesRaw(db, tenantId)
    expect(cash.baseCurrency).toBe('EUR')
    expect(cash.grandTotalBase).toEqual(expect.any(Number))

    const history = await fetchValuationHistoryRaw(db, tenantId, null, '2026-02-27', '2026-03-06')
    expect(history.valuations.length).toBeGreaterThan(0)

    const performance = await fetchPerformanceRaw(db, tenantId, null, '1Y')
    expect(performance.returns?.twr).toEqual(expect.any(Number))

    const tools = new Set(calls().map((r) => r.tool))
    expect(tools).toEqual(
      new Set([
        'get_accounts',
        'get_holdings',
        'get_asset',
        'get_asset_allocation',
        'get_asset_taxonomy_assignments',
        'get_cash_balances',
        'get_valuation_history',
        'get_performance',
      ]),
    )
  })

  it('reads the healthz with a GET and no Authorization header', async () => {
    await boot()
    await fetchHealth(ctx.db, ctx.tenantId)
    const get = server().requests.find((r) => r.method === 'GET')
    expect(get?.path).toBe('/api/v1/healthz')
    expect(get?.headers['authorization']).toBeUndefined()
  })

  it('reports an unclassified asset as an empty assignment list, not an error', async () => {
    await boot()
    const unclassified = await fetchTaxonomyAssignmentsRaw(ctx.db, ctx.tenantId, 'ZZ00000000069')
    expect(unclassified.assignments.filter((a) => a.taxonomyId === 'asset_classes')).toEqual([])
  })

  it('throws the server message for a tool error without echoing the request', async () => {
    await boot()
    const error = await fetchTaxonomyAssignmentsRaw(ctx.db, ctx.tenantId, 'ZZNOSUCHASSET').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(WealthfolioError)
    expect((error as WealthfolioError).kind).toBe('tool')
    expect((error as WealthfolioError).message).toContain('was not found')
  })

  it('surfaces the allocation tool error when a holding is unpriced', async () => {
    await boot('null-money')
    await expect(fetchAllocationRaw(ctx.db, ctx.tenantId)).rejects.toMatchObject({
      kind: 'tool',
      message: expect.stringContaining('allocation valuation is incomplete') as string,
    })
  })
})

describe('caps and windows', () => {
  it('flags a capped all-account holdings list, and not a small one that says truncated', async () => {
    await boot('over-100')
    const all = await fetchHoldingsRaw(ctx.db, ctx.tenantId, null)
    expect(all.holdings).toHaveLength(100)
    expect(all.originalCount).toBe(109)
    expect(isHoldingsCapped(all)).toBe(true)

    // Three rows with `truncated: true` and `originalCount: 4`: only cash was left out.
    const one = await fetchHoldingsRaw(ctx.db, ctx.tenantId, SECURITIES_ACCOUNT)
    expect(one.truncated).toBe(true)
    expect(one.holdings.length).toBeLessThan(100)
    expect(isHoldingsCapped(one)).toBe(false)
  })

  it('refuses a window longer than 400 days before sending anything', async () => {
    await boot()
    await expect(
      fetchValuationHistoryRaw(ctx.db, ctx.tenantId, null, '2025-07-19', '2026-12-01'),
    ).rejects.toMatchObject({ kind: 'refused' })
    expect(server().requests).toHaveLength(0)
  })

  it('accepts a 400-day window, and flags a truncated reply', async () => {
    await boot('history-501')
    const history = await fetchValuationHistoryRaw(ctx.db, ctx.tenantId, null, '2025-10-28', '2026-12-01')
    expect(history.valuations).toHaveLength(400)
    expect(history.originalCount).toBe(501)
    expect(isHistoryTruncated(history)).toBe(true)
  })

  it.each([
    ['2026-03-06', '2026-02-27'],
    ['2026-02-30', '2026-03-06'],
    ['not-a-date', '2026-03-06'],
  ])('refuses the window %s..%s', async (start, end) => {
    await boot()
    await expect(fetchValuationHistoryRaw(ctx.db, ctx.tenantId, null, start, end)).rejects.toMatchObject({
      kind: 'refused',
    })
  })

  it('keeps an empty history empty', async () => {
    await boot()
    const empty = await fetchValuationHistoryRaw(ctx.db, ctx.tenantId, null, '2026-01-01', '2026-02-15')
    expect(isHistoryTruncated(empty)).toBe(false)
  })
})

describe('money', () => {
  it('accepts money as a number and as a decimal string', async () => {
    const { holdingsResultSchema, cashBalancesResultSchema } = await import('../../src/adapters/wealthfolio/types.ts')
    const row = { quantity: '2.5', marketValueBase: 12.5, price: '5', costBasisBase: '-1.25' }
    const parsed = holdingsResultSchema.parse({ holdings: [row], totalValue: '12.50' })
    expect(parsed.holdings[0]).toMatchObject({ quantity: 2.5, marketValueBase: 12.5, price: 5, costBasisBase: -1.25 })
    expect(parsed.totalValue).toBe(12.5)

    expect(() => holdingsResultSchema.parse({ holdings: [{ ...row, quantity: '1e3' }] })).toThrow()
    expect(() => holdingsResultSchema.parse({ holdings: [{ ...row, quantity: '1,000.00' }] })).toThrow()
    expect(() => holdingsResultSchema.parse({ holdings: [{ ...row, quantity: 'NaN' }] })).toThrow()
    expect(() => holdingsResultSchema.parse({ holdings: [{ ...row, quantity: null }] })).toThrow()

    const cash = cashBalancesResultSchema.parse({
      accounts: [{ accountId: 'a', balances: [{ currency: 'EUR', amount: '7.00' }], totalBaseCurrency: null }],
      grandTotalBase: null,
      baseCurrency: 'EUR',
    })
    expect(cash.grandTotalBase).toBeNull()
  })

  it('lets null money through the schema and does not turn it into zero', async () => {
    await boot('null-money')
    const held = await fetchHoldingsRaw(ctx.db, ctx.tenantId, '00000000-0000-4000-8000-000000000102')
    expect(held.totalValue).toBeNull()
    expect(held.holdings[0]?.marketValueBase).toBeNull()
    expect(held.holdings[0]?.price).toBeUndefined()
    expect(held.holdings[0]?.quantity).toBe(2)

    const cash = await fetchCashBalancesRaw(ctx.db, ctx.tenantId)
    expect(cash.grandTotalBase).toBeNull()
    expect(cash.accounts.some((a) => a.totalBaseCurrency === null)).toBe(true)
  })
})

describe('failure modes', () => {
  it('reports an unusable token as an auth error', async () => {
    await boot('bad-pat')
    await expect(fetchAccountsRaw(ctx.db, ctx.tenantId)).rejects.toMatchObject({ kind: 'auth', status: 401 })
  })

  it('fails with a config error and no request when nothing is configured', async () => {
    await boot()
    const { pointTenantAt } = await import('../helpers/wealthfolio.ts')
    pointTenantAt(ctx.db, ctx.tenantId, '', '')
    await expect(fetchAccountsRaw(ctx.db, ctx.tenantId)).rejects.toMatchObject({ kind: 'config' })
    expect(server().requests).toHaveLength(0)
  })

  it.each([
    ['a URL with a query', 'http://127.0.0.1:1/?secret=1'],
    ['a URL with credentials', 'http://user:pw@127.0.0.1:1'],
    ['a non-http scheme', 'file:///etc/passwd'],
    ['no scheme', 'wealthfolio.example'],
  ])('refuses %s', async (_name, url) => {
    await boot()
    const { pointTenantAt } = await import('../helpers/wealthfolio.ts')
    pointTenantAt(ctx.db, ctx.tenantId, url, TEST_PAT)
    const error = await fetchAccountsRaw(ctx.db, ctx.tenantId).catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'config' })
    expect(String((error as Error).message)).not.toContain('secret')
    expect(String((error as Error).message)).not.toContain('pw@')
  })

  it('does not follow a redirect, and does not send the token to it', async () => {
    await boot()
    const target = await startFakeWealthfolio({ pat: TEST_PAT })
    try {
      vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
        expect(init?.redirect).toBe('manual')
        return Promise.resolve(
          new Response(null, { status: 307, headers: { location: `${target.url}/mcp` } }),
        )
      })
      await expect(fetchAccountsRaw(ctx.db, ctx.tenantId)).rejects.toMatchObject({ kind: 'redirect', status: 307 })
      expect(target.requests).toHaveLength(0)
    } finally {
      await target.close()
    }
  })

  it.each([
    ['an HTML page', 'text/html', '<html>login</html>'],
    ['JSON that is not JSON-RPC for this id', 'application/json', '{"hello":"world"}'],
    ['broken JSON', 'application/json', '{"jsonrpc":'],
    ['a broken event', 'text/event-stream', 'data: {not json\n\n'],
    ['an empty body', 'application/json', ''],
  ])('treats %s as a protocol error, not data', async (_name, type, body) => {
    await boot()
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': type } })),
    )
    const error = await fetchAccountsRaw(ctx.db, ctx.tenantId).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(WealthfolioError)
    expect((error as WealthfolioError).kind).toBe('protocol')
  })

  it('rejects a payload whose shape has changed, naming the tool', async () => {
    await boot()
    vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
      const id = (JSON.parse(String(init?.body)) as { id: number }).id
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { structuredContent: { accounts: [{ id: 1 }] }, isError: false } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    })
    const error = await fetchAccountsRaw(ctx.db, ctx.tenantId).catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'shape' })
    expect((error as Error).message).toContain('get_accounts')
  })

  it('maps a JSON-RPC error to an rpc error', async () => {
    await boot()
    vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
      const id = (JSON.parse(String(init?.body)) as { id: number }).id
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown tool' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    })
    await expect(fetchAccountsRaw(ctx.db, ctx.tenantId)).rejects.toMatchObject({ kind: 'rpc' })
  })

  it('times out a hung connection with a network error and passes a 20 s signal', async () => {
    await boot()
    const seen: (AbortSignal | undefined)[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
      seen.push(init?.signal ?? undefined)
      return Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
    })
    const error = await fetchAccountsRaw(ctx.db, ctx.tenantId).catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'network' })
    expect(timeout).toHaveBeenCalledWith(20_000)
    expect(seen[0]).toBeDefined()
    expect((error as Error).message).not.toContain('127.0.0.1')
  })

  it('actually aborts a connection that never answers', async () => {
    await boot()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new DOMException('t', 'TimeoutError')))
    const error = await fetchAccountsRaw(ctx.db, ctx.tenantId).catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'network' })
  })
})

describe('the probe', () => {
  it('passes against a read-only token with everything priced', async () => {
    await boot()
    const report = await probeWealthfolio(ctx.db, ctx.tenantId)
    expect(report.checks.map((c) => `${c.path} ${c.status}`)).toEqual([
      '/api/v1/healthz ok',
      '/mcp tools/list ok',
      '/mcp tools/call get_accounts ok',
      '/mcp tools/call get_cash_balances ok',
      '/mcp tools/call get_holdings ok',
    ])
    expect(report.status).toBe('ok')
  })

  it('works over the session dialect too', async () => {
    await boot('session-required', 'json')
    const report = await probeWealthfolio(ctx.db, ctx.tenantId)
    expect(report.status).toBe('ok')
  })

  it('fails closed when any listed tool has no readOnlyHint, and calls no tool', async () => {
    await boot('writable-tool')
    const report = await probeWealthfolio(ctx.db, ctx.tenantId)
    expect(report.status).toBe('shape-mismatch')
    const tools = report.checks.find((c) => c.path === '/mcp tools/list')
    expect(tools?.status).toBe('shape-mismatch')
    expect(tools?.error).toContain('not marked read-only')
    expect(tools?.error).toContain('get_holdings')
    expect(calls().some((r) => r.rpcMethod === 'tools/call')).toBe(false)
  })

  it('names a missing required tool', async () => {
    await boot()
    const real = globalThis.fetch
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const response = await real(input, init)
      if (!String(init?.body).includes('"tools/list"')) return response
      const text = await response.text()
      return new Response(text.replaceAll('get_performance', 'get_perf0rmance'), {
        status: response.status,
        headers: response.headers,
      })
    })
    const report = await probeWealthfolio(ctx.db, ctx.tenantId)
    expect(report.status).toBe('shape-mismatch')
    expect(report.checks.find((c) => c.path === '/mcp tools/list')?.error).toContain('get_performance')
  })

  it('reports a base-currency mismatch in plain words', async () => {
    await boot()
    const base = config.BASE_CURRENCY
    const other = base === 'USD' ? 'GBP' : 'USD'
    const real = globalThis.fetch
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const response = await real(input, init)
      if (!String(init?.body).includes('get_cash_balances')) return response
      const text = await response.text()
      return new Response(text.replaceAll(`"baseCurrency":"${base}"`, `"baseCurrency":"${other}"`).replaceAll(`\\"baseCurrency\\":\\"${base}\\"`, `\\"baseCurrency\\":\\"${other}\\"`), {
        status: response.status,
        headers: response.headers,
      })
    })
    const report = await probeWealthfolio(ctx.db, ctx.tenantId)
    expect(report.status).toBe('shape-mismatch')
    const cash = report.checks.find((c) => c.path === '/mcp tools/call get_cash_balances')
    expect(cash?.error).toContain(`base currency is ${other}`)
    expect(cash?.error).toContain(`Balancr is set to ${base}`)
  })

  it('fails loudly on null money in cash and in holdings', async () => {
    await boot('null-money')
    const report = await probeWealthfolio(ctx.db, ctx.tenantId)
    expect(report.status).toBe('shape-mismatch')
    const cash = report.checks.find((c) => c.path === '/mcp tools/call get_cash_balances')
    const holdings = report.checks.find((c) => c.path === '/mcp tools/call get_holdings')
    expect(cash?.status).toBe('shape-mismatch')
    expect(cash?.error).toContain('no total in the base currency')
    expect(holdings?.status).toBe('shape-mismatch')
    expect(holdings?.error).toContain('no price or value')
  })

  it('warns, without failing, when all-account holdings hit the cap', async () => {
    await boot('over-100')
    const report = await probeWealthfolio(ctx.db, ctx.tenantId)
    expect(report.status).toBe('ok')
    expect(report.warnings.join(' ')).toContain('cap')
  })

  it('reports an unusable token as unreachable and never throws', async () => {
    await boot('bad-pat')
    const report = await probeWealthfolio(ctx.db, ctx.tenantId)
    expect(report.status).toBe('unreachable')
    expect(report.checks.find((c) => c.path === '/mcp tools/list')?.status).toBe('unreachable')
  })

  it('reports an unconfigured tenant as unreachable and never throws', async () => {
    await boot()
    const { pointTenantAt } = await import('../helpers/wealthfolio.ts')
    pointTenantAt(ctx.db, ctx.tenantId, '', '')
    const report = await probeWealthfolio(ctx.db, ctx.tenantId)
    expect(report.status).toBe('unreachable')
  })

  it('reports a dead host as unreachable and never throws', async () => {
    await boot()
    await fake?.close()
    const report = await probeWealthfolio(ctx.db, ctx.tenantId)
    expect(report.status).toBe('unreachable')
    expect(report.checks).toHaveLength(1)
  })

  it('writableTools lists exactly the tools without readOnlyHint true', () => {
    expect(
      writableTools([
        { name: 'a', annotations: { readOnlyHint: true } },
        { name: 'b', annotations: { readOnlyHint: false } },
        { name: 'c', annotations: {} },
        { name: 'd', annotations: null },
        { name: 'e' },
      ]),
    ).toEqual(['b', 'c', 'd', 'e'])
  })

  it('lists tools, all read-only, from the fixture', async () => {
    await boot()
    const list = await listTools(ctx.db, ctx.tenantId)
    expect(list.tools).toHaveLength(46)
    expect(writableTools(list.tools)).toEqual([])
  })
})
