/**
 * Balancr never writes to Wealthfolio, and this is what keeps that true (#657).
 *
 * Same promise and same two halves as `ghostfolio-guard.test.ts`. **The type guard
 * protects the adapter's callers**: no exported function takes a path, a method, a
 * JSON-RPC method or a tool name, so `fetchX(db, tenant, 'commit_account_change')` does not
 * compile. **The source scan catches the file that goes around it**: a new `fetch(`, a
 * second HTTP method, an `eval`. The runtime half proves the allowlist refuses BEFORE any
 * request, which matters because a refusal after the connection opened would already have
 * sent the token.
 *
 * What Wealthfolio can do through a write-scoped token (`commit_account_change`,
 * `refresh_market_data`, ...) is somebody else's settings page. What Balancr can do is
 * this file's business, and it is exactly: one POST to `/mcp`, one GET to
 * `/api/v1/healthz`, eight tools, four JSON-RPC methods.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi, type Mock } from 'vitest'

/**
 * A test-only seam over the real allowlist: it forwards everything, except for the values
 * a test puts in `deny`, which it refuses the way the real one does. This is how the
 * runtime checks inside `invoke`, `callTool` and `postMcp` are shown to be load-bearing:
 * the typed callers can never produce a bad value, so the only way to see those calls
 * matter is to make the list itself say no.
 */
const deny = vi.hoisted(() => ({ tools: new Set<string>(), methods: new Set<string>() }))
vi.mock('../../src/adapters/wealthfolio/allowlist.ts', async (importOriginal) => {
  const real: typeof import('../../src/adapters/wealthfolio/allowlist.ts') = await importOriginal()
  const { WealthfolioError } = await import('../../src/adapters/wealthfolio/types.ts')
  return {
    ...real,
    assertAllowedTool(value: unknown): void {
      if (typeof value === 'string' && deny.tools.has(value)) {
        throw new WealthfolioError('refused: tool is not on the allowlist (test)', '/mcp', 'refused')
      }
      real.assertAllowedTool(value)
    },
    assertAllowedRpcMethod(value: unknown): void {
      if (typeof value === 'string' && deny.methods.has(value)) {
        throw new WealthfolioError('refused: method is not on the allowlist (test)', '/mcp', 'refused')
      }
      real.assertAllowedRpcMethod(value)
    },
  }
})
import {
  ALLOWED_RPC_METHODS,
  ALLOWED_TOOLS,
  assertAllowedRpcMethod,
  assertAllowedTool,
  isAllowedRpcMethod,
  isAllowedTool,
} from '../../src/adapters/wealthfolio/allowlist.ts'
import * as client from '../../src/adapters/wealthfolio/client.ts'
import type { PerformancePeriod } from '../../src/adapters/wealthfolio/types.ts'
import type { Db } from '../../src/db/index.ts'
import { TEST_PAT, wealthfolioDb } from '../helpers/wealthfolio.ts'

const DIR = 'src/adapters/wealthfolio'
const FILES = readdirSync(DIR)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => `${DIR}/${name}`)
  .sort()

/** Source with comments removed: the files name the write tools while explaining the rule. */
const stripComments = (code: string): string =>
  code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')

const read = (file: string): string => stripComments(readFileSync(file, 'utf8'))
const allSource = (): string => FILES.map(read).join('\n')
const clientSource = (): string => read(`${DIR}/client.ts`)

/** Every other way to open a connection. `node:http` also covers `node:http2`; both are named. */
const TRANSPORT_WORDS = [
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'node:http',
  'node:http2',
  'node:https',
  'node:net',
  'node:tls',
  'node:dgram',
  'child_process',
  'undici',
  'axios',
  'got(',
]

/** Ways to hold or reach `fetch` other than the literal call the scan counts. */
const FETCH_ALIASES: readonly [string, RegExp][] = [
  ['globalThis.fetch', /globalThis\s*\.\s*fetch/],
  ['globalThis[', /globalThis\s*\[/],
  ['Reflect.apply', /Reflect\s*\.\s*apply/],
  ['Reflect.get', /Reflect\s*\.\s*get/],
  ['= fetch', /=\s*fetch\b(?!\s*\()/],
  [': fetch,', /:\s*fetch\s*,/],
  ['(fetch)', /\(\s*fetch\s*\)/],
]

/** What the scan flags in comment-stripped source: fetch aliasing and any other transport. */
const findBypasses = (code: string): string[] => [
  ...FETCH_ALIASES.filter(([, re]) => re.test(code)).map(([name]) => name),
  ...TRANSPORT_WORDS.filter((word) => code.includes(word)),
]

let db: Db
let tenantId: string
type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>
let fetchSpy: Mock<FetchFn>

beforeEach(() => {
  ;({ db, tenantId } = wealthfolioDb('http://127.0.0.1:9'))
  fetchSpy = vi.fn<FetchFn>(() => Promise.reject(new Error('no network in this test')))
  vi.stubGlobal('fetch', fetchSpy)
  client.resetWealthfolioSession()
})

afterEach(() => {
  deny.tools.clear()
  deny.methods.clear()
  vi.unstubAllGlobals()
  client.resetWealthfolioSession()
})

describe('the request surface, by source', () => {
  it('has exactly two fetch call sites: the /mcp POST and the healthz GET', () => {
    for (const file of FILES) {
      const code = read(file)
      const calls = code.match(/\bfetch\s*\(/g) ?? []
      expect(calls.length, file).toBe(file.endsWith('client.ts') ? 2 : 0)
    }
    // No other way to open a connection.
    for (const word of TRANSPORT_WORDS) {
      expect(allSource(), word).not.toContain(word)
    }
  })

  it('names only POST and GET as HTTP methods, one each, at the two sites', () => {
    const code = clientSource()
    const literal = code.match(/\bmethod:\s*'[A-Za-z]+'/g) ?? []
    expect(literal).toEqual(["method: 'POST'", "method: 'GET'"])

    // Every other `method:` is the JSON-RPC body field, fed from the typed parameter.
    const others = (code.match(/\bmethod:\s*[^'\s][^,}]*/g) ?? []).map((m) => m.trim())
    expect(others).toEqual(['method: rpcMethod'])

    // Each literal sits directly inside its own `fetch(` call.
    const post = /fetch\(`\$\{conn\.base\}\$\{MCP_PATH\}`,\s*\{\s*method: 'POST'/
    const get = /fetch\(`\$\{conn\.base\}\$\{HEALTH_PATH\}`,\s*\{\s*method: 'GET'/
    expect(post.test(code)).toBe(true)
    expect(get.test(code)).toBe(true)
  })

  it('builds both URLs from two constants, and nothing else is requested', () => {
    const code = clientSource()
    expect(code).toContain("const MCP_PATH = '/mcp'")
    expect(code).toContain("const HEALTH_PATH = '/api/v1/healthz'")
    // The only path-like string literals in the adapter are those two.
    const paths = [...allSource().matchAll(/['"`](\/[a-z][\w/.-]*)['"`]/g)].map((m) => m[1])
    expect(new Set(paths.filter((p) => p !== undefined && /^\/(?:mcp|api)/.test(p)))).toEqual(
      new Set(['/mcp', '/api/v1/healthz']),
    )
  })

  it('has no eval, no dynamic Function and no dynamic import', () => {
    const code = allSource()
    expect(code).not.toMatch(/\beval\s*\(/)
    expect(code).not.toMatch(/\bnew\s+Function\s*\(/)
    expect(code).not.toMatch(/\bFunction\s*\(/)
    expect(code).not.toMatch(/\bimport\s*\(/)
    expect(code).not.toMatch(/\brequire\s*\(/)
  })

  it('no module captures fetch by reference', () => {
    for (const file of FILES) {
      const code = read(file)
      expect(findBypasses(code), file).toEqual([])
      // The only `fetch` tokens are the two literal call sites in client.ts.
      const tokens = code.match(/\bfetch\b/g) ?? []
      expect(tokens.length, file).toBe(file.endsWith('client.ts') ? 2 : 0)
    }
  })

  it('the scan flags what it is meant to flag, and the real source is clean', () => {
    const bad: [string, string][] = [
      ['const f = fetch;', '= fetch'],
      ["globalThis['fet'+'ch'](u)", 'globalThis['],
      ['globalThis.fetch(u)', 'globalThis.fetch'],
      ['Reflect.apply(fetch, null, [u])', 'Reflect.apply'],
      ["Reflect.get(globalThis, 'fetch')", 'Reflect.get'],
      ['const o = { fetch: fetch, a: 1 }', ': fetch,'],
      ['wrap(fetch)', '(fetch)'],
      ["import x from 'node:http2'", 'node:http2'],
      ["import tls from 'node:tls'", 'node:tls'],
      ["import d from 'node:dgram'", 'node:dgram'],
      ["import n from 'node:net'", 'node:net'],
      ["import c from 'child_process'", 'child_process'],
      ["import { request } from 'undici'", 'undici'],
      ['new XMLHttpRequest()', 'XMLHttpRequest'],
      ['new WebSocket(u)', 'WebSocket'],
      ['new EventSource(u)', 'EventSource'],
    ]
    for (const [snippet, expected] of bad) expect(findBypasses(snippet), snippet).toContain(expected)
    // A literal call is the allowed shape, not a finding.
    expect(findBypasses('const r = await fetch(url, { method: "GET" })')).toEqual([])
    expect(findBypasses(allSource())).toEqual([])
  })

  it('does not follow redirects and does not accept a RequestInit', () => {
    const code = clientSource()
    expect(code.match(/redirect:\s*'manual'/g)).toHaveLength(2)
    expect(code).not.toContain('RequestInit')
    expect(code).not.toContain('redirect: \'follow\'')
  })

  it('does not use the MCP SDK', () => {
    expect(allSource()).not.toContain('@modelcontextprotocol')
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      dependencies?: Record<string, string>
    }
    expect(Object.keys(pkg.dependencies ?? {}).filter((d) => d.includes('modelcontextprotocol'))).toEqual([])
  })

  it('names no write tool anywhere in code', () => {
    // Tools that exist on a write-scoped token. Naming one in code is the risk; the
    // allowlist is what keeps a name from reaching the wire even so.
    const writers = [
      'commit_account_change',
      'prepare_',
      'refresh_market_data',
      'create_',
      'update_',
      'delete_',
      'import_csv',
      'commit_',
      'save_',
    ]
    const code = allSource()
    expect(writers.filter((name) => code.includes(`'${name}`) || code.includes(`"${name}`))).toEqual([])
  })

  it('keeps the tool and method lists exactly as decided', () => {
    expect([...ALLOWED_TOOLS]).toEqual([
      'get_accounts',
      'get_holdings',
      'get_asset',
      'get_asset_allocation',
      'get_asset_taxonomy_assignments',
      'get_cash_balances',
      'get_valuation_history',
      'get_performance',
    ])
    expect([...ALLOWED_RPC_METHODS]).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
  })

  it('has every tool name in code come from the allowlist', () => {
    const code = clientSource()
    const used = [...code.matchAll(/['"](get_[a-z_]+)['"]/g)].map((m) => m[1] as string)
    expect(used.length).toBeGreaterThan(0)
    expect(used.filter((name) => !(ALLOWED_TOOLS as readonly string[]).includes(name))).toEqual([])
  })
})

describe('the exported surface', () => {
  it('is exactly the typed reads, the health check, the list, the reset and the helpers', () => {
    expect(Object.keys(client).sort()).toEqual(
      [
        'HISTORY_MAX_DAYS',
        'HOLDINGS_CAP',
        'fetchAccountsRaw',
        'fetchAllocationRaw',
        'fetchAssetRaw',
        'fetchCashBalancesRaw',
        'fetchHealth',
        'fetchHoldingsRaw',
        'fetchPerformanceRaw',
        'fetchTaxonomyAssignmentsRaw',
        'fetchValuationHistoryRaw',
        'isHistoryTruncated',
        'isHoldingsCapped',
        'listTools',
        'resetWealthfolioSession',
        'wealthfolioProtocolMode',
      ].sort(),
    )
  })

  it('has no exported parameter named for a path, URL, method or tool', () => {
    const code = readFileSync(`${DIR}/client.ts`, 'utf8')
    const signatures = [...code.matchAll(/export (?:async )?function (\w+)\(([^)]*)\)/g)]
    expect(signatures.length).toBeGreaterThan(8)
    for (const [, name, params] of signatures) {
      const names = (params ?? '').split(',').map((p) => p.trim().split(/[:=?\s]/)[0] ?? '')
      expect(
        names.filter((n) => /^(path|url|uri|endpoint|method|rpcMethod|tool|toolName|name|headers|body|init|options?)$/i.test(n) && n !== 'options'),
        String(name),
      ).toEqual([])
    }
  })

  it('has no exported type that carries a method, a body or a tool name', () => {
    expectTypeOf(client.fetchPerformanceRaw).parameter(3).toEqualTypeOf<PerformancePeriod>()
    expectTypeOf(client.fetchHoldingsRaw).parameter(2).toEqualTypeOf<string | null>()
    expectTypeOf(client.fetchAssetRaw).parameters.toEqualTypeOf<[Db, string, string]>()
    expectTypeOf(client.fetchHealth).parameters.toEqualTypeOf<[Db, string]>()
    expectTypeOf(client.listTools).parameters.toEqualTypeOf<[Db, string]>()
    expectTypeOf(client.resetWealthfolioSession).toBeCallableWith('tenant')
    expectTypeOf(client.resetWealthfolioSession).toBeCallableWith()
  })

  it('does not compile when a tool name, method or path is passed where a value belongs', () => {
    const never = async (): Promise<void> => {
      // @ts-expect-error a tool name is not a performance period
      await client.fetchPerformanceRaw(db, tenantId, null, 'commit_account_change')
      // @ts-expect-error a JSON-RPC method is not a performance period
      await client.fetchPerformanceRaw(db, tenantId, null, 'tools/call')
      // @ts-expect-error fetchHealth takes no path
      await client.fetchHealth(db, tenantId, '/api/v1/accounts')
      // @ts-expect-error listTools takes no method
      await client.listTools(db, tenantId, 'tools/call')
      // @ts-expect-error no request options of any kind
      await client.fetchAccountsRaw(db, tenantId, { method: 'POST' })
      // @ts-expect-error not a tool argument either
      await client.fetchAccountsRaw(db, tenantId, { tool: 'commit_account_change' })
      // @ts-expect-error no custom path
      await client.fetchAllocationRaw(db, tenantId, { path: '/x' })
    }
    // Only the compile-time half matters; this is never run.
    expect(typeof never).toBe('function')
  })
})

describe('refused before any request', () => {
  it('refuses a method or tool that is not on the allowlist', () => {
    for (const method of ['resources/read', 'prompts/get', 'tools/call2', 'initialize ', '', undefined, 7, null]) {
      expect(isAllowedRpcMethod(method)).toBe(false)
      expect(() => assertAllowedRpcMethod(method)).toThrowError(/not on the allowlist/)
    }
    for (const tool of [
      'commit_account_change',
      'refresh_market_data',
      'prepare_asset_update',
      'get_holdings ',
      'GET_HOLDINGS',
      '__proto__',
      'toString',
      '',
      undefined,
      {},
    ]) {
      expect(isAllowedTool(tool)).toBe(false)
      expect(() => assertAllowedTool(tool)).toThrowError(/not on the allowlist/)
    }
    for (const method of ALLOWED_RPC_METHODS) expect(() => assertAllowedRpcMethod(method)).not.toThrow()
    for (const tool of ALLOWED_TOOLS) expect(() => assertAllowedTool(tool)).not.toThrow()
  })

  it('throws a WealthfolioError of kind refused, without the PAT', () => {
    try {
      assertAllowedTool('commit_account_change')
      expect.unreachable()
    } catch (error) {
      expect(error).toMatchObject({ name: 'WealthfolioError', kind: 'refused' })
      expect(String((error as Error).message)).not.toContain(TEST_PAT)
    }
  })

  it('a disallowed period is refused and fetch is never called', async () => {
    await expect(client.fetchPerformanceRaw(db, tenantId, null, 'commit_account_change' as never)).rejects.toMatchObject({
      kind: 'refused',
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('a malformed identifier or date is refused and fetch is never called', async () => {
    await expect(client.fetchHoldingsRaw(db, tenantId, 'a b')).rejects.toMatchObject({ kind: 'refused' })
    await expect(client.fetchHoldingsRaw(db, tenantId, '')).rejects.toMatchObject({ kind: 'refused' })
    await expect(client.fetchAssetRaw(db, tenantId, 'x\nmcp-name: evil')).rejects.toMatchObject({ kind: 'refused' })
    await expect(client.fetchTaxonomyAssignmentsRaw(db, tenantId, '  ')).rejects.toMatchObject({ kind: 'refused' })
    await expect(client.fetchValuationHistoryRaw(db, tenantId, null, '2026-13-01', '2026-12-01')).rejects.toMatchObject({
      kind: 'refused',
    })
    await expect(
      client.fetchValuationHistoryRaw(db, tenantId, null, '2020-01-01', '2026-12-01'),
    ).rejects.toMatchObject({ kind: 'refused' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('the runtime allowlist checks are load-bearing: a list that says no stops the call before fetch', async () => {
    // The typed API cannot pass a bad value, so make the list refuse a good one. If the
    // assert calls in `invoke`, `callTool` and `postMcp` were deleted, each of these
    // would go to the network instead of being refused.
    deny.tools.add('get_accounts')
    await expect(client.fetchAccountsRaw(db, tenantId)).rejects.toMatchObject({ kind: 'refused' })
    expect(fetchSpy).not.toHaveBeenCalled()
    deny.tools.clear()

    deny.methods.add('tools/call')
    await expect(client.fetchAccountsRaw(db, tenantId)).rejects.toMatchObject({ kind: 'refused' })
    await expect(client.fetchHoldingsRaw(db, tenantId, 'acc-1')).rejects.toMatchObject({ kind: 'refused' })
    deny.methods.clear()
    deny.methods.add('tools/list')
    await expect(client.listTools(db, tenantId)).rejects.toMatchObject({ kind: 'refused' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('the check inside postMcp refuses a method that only the handshake reaches', async () => {
    // Session fallback: the first (sessionless) call is rejected with a 400, then
    // `initialize` is refused by the list before it is sent. One fetch, not two.
    deny.methods.add('initialize')
    fetchSpy.mockImplementation(() => Promise.resolve(new Response('{}', { status: 400 })))
    await expect(client.fetchAccountsRaw(db, tenantId)).rejects.toMatchObject({ kind: 'refused' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const sent = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as { method: string }
    expect(sent.method).toBe('tools/call')
  })

  it('every allowed read opens exactly the /mcp POST, and the healthz opens exactly one GET', async () => {
    const seen: { url: string; method: string | undefined; tool: string | null }[] = []
    fetchSpy.mockImplementation((input: string | URL, init?: RequestInit) => {
      const body = init?.body === undefined ? null : (JSON.parse(String(init.body)) as { params?: { name?: string } })
      seen.push({ url: String(input), method: init?.method, tool: body?.params?.name ?? null })
      return Promise.reject(new Error('stop'))
    })

    await client.fetchHealth(db, tenantId).catch(() => {})
    await client.fetchAccountsRaw(db, tenantId).catch(() => {})
    await client.fetchHoldingsRaw(db, tenantId, 'acc-1').catch(() => {})
    await client.fetchAssetRaw(db, tenantId, 'asset-1').catch(() => {})
    await client.fetchAllocationRaw(db, tenantId).catch(() => {})
    await client.fetchTaxonomyAssignmentsRaw(db, tenantId, 'TICK').catch(() => {})
    await client.fetchCashBalancesRaw(db, tenantId).catch(() => {})
    await client.fetchValuationHistoryRaw(db, tenantId, null, '2026-01-01', '2026-02-01').catch(() => {})
    await client.fetchPerformanceRaw(db, tenantId, null, '1Y').catch(() => {})
    await client.listTools(db, tenantId).catch(() => {})

    expect(new Set(seen.map((s) => `${s.method} ${new URL(s.url).pathname}`))).toEqual(
      new Set(['GET /api/v1/healthz', 'POST /mcp']),
    )
    const tools = new Set(seen.map((s) => s.tool).filter((t) => t !== null))
    expect([...tools].sort()).toEqual([...ALLOWED_TOOLS].sort())
  })
})
