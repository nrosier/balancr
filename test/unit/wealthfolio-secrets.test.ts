/**
 * The PAT and the Wealthfolio URL never leave through a log line or an error message
 * (#657). Both are scanned as strings, across every failure the adapter can produce,
 * including a server that echoes the token and the URL back at us.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const logged = vi.hoisted(() => ({ lines: [] as string[] }))

vi.mock('../../src/logger.ts', () => {
  const record =
    () =>
    (...args: unknown[]): void => {
      logged.lines.push(
        args
          .map((a) => {
            try {
              return a instanceof Error ? `${a.name}: ${a.message}` : JSON.stringify(a)
            } catch {
              return String(a)
            }
          })
          .join(' '),
      )
    }
  const make = (): Record<string, unknown> => ({
    debug: record(),
    info: record(),
    warn: record(),
    error: record(),
    trace: record(),
    fatal: record(),
    child: () => make(),
  })
  return { logger: make() }
})

const { startFakeWealthfolio } = await import('../../scripts/fake-backend/wealthfolio-server.ts')
const client = await import('../../src/adapters/wealthfolio/client.ts')
const { probeWealthfolio, describeWealthfolioProbeFailure } = await import('../../src/adapters/wealthfolio/probe.ts')
const { TEST_PAT, wealthfolioDb, pointTenantAt } = await import('../helpers/wealthfolio.ts')

type Fake = Awaited<ReturnType<typeof startFakeWealthfolio>>
let fake: Fake
let db: ReturnType<typeof wealthfolioDb>['db']
let tenantId: string
let url: string
let host: string
const messages: string[] = []

/** Runs `run`, records the thrown message, and returns it. */
async function failure(run: () => Promise<unknown>): Promise<string> {
  try {
    await run()
  } catch (error) {
    const text = error instanceof Error ? `${error.name}: ${error.message}\n${String(error.stack)}` : String(error)
    messages.push(text)
    return text
  }
  throw new Error('expected a failure')
}

beforeEach(async () => {
  logged.lines.length = 0
  messages.length = 0
  fake = await startFakeWealthfolio({ pat: TEST_PAT })
  ;({ db, tenantId } = wealthfolioDb(fake.url))
  url = fake.url
  host = new URL(url).host
  client.resetWealthfolioSession()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  client.resetWealthfolioSession()
  await fake.close()
})

function assertClean(extra: string[] = []): void {
  const everything = [...logged.lines, ...messages, ...extra].join('\n')
  expect(everything).not.toContain(TEST_PAT)
  expect(everything).not.toContain('TESTONLY')
  expect(everything).not.toContain(host)
  expect(everything).not.toContain(url)
  // A bearer value that is not redacted. The word alone may appear in a server's text.
  expect(everything).not.toMatch(/Bearer\s+(?!\[redacted\])\S/i)
}

describe('the PAT and URL stay out of logs and errors', () => {
  it('on a rejected token', async () => {
    fake.setModes(['bad-pat'])
    await failure(() => client.fetchAccountsRaw(db, tenantId))
    assertClean()
  })

  it('on a server that is down', async () => {
    await fake.close()
    await failure(() => client.fetchAccountsRaw(db, tenantId))
    await failure(() => client.fetchHealth(db, tenantId))
    fake = await startFakeWealthfolio()
    assertClean()
  })

  it('on a network error whose own message names the URL', async () => {
    vi.stubGlobal('fetch', () => {
      const cause = Object.assign(new Error(`connect ECONNREFUSED ${host}`), { code: 'ECONNREFUSED' })
      return Promise.reject(new TypeError(`fetch failed for ${url}/mcp with ${TEST_PAT}`, { cause }))
    })
    const text = await failure(() => client.fetchAccountsRaw(db, tenantId))
    expect(text).toContain('network')
    assertClean()
  })

  it('on a server that echoes the token and the URL in a tool error', async () => {
    vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
      const id = (JSON.parse(String(init?.body)) as { id: number }).id
      const echo = `bad request to ${url}/mcp with Authorization: Bearer ${TEST_PAT} at ${host}`
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: echo }] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    })
    const text = await failure(() => client.fetchAccountsRaw(db, tenantId))
    expect(text).toContain('failed on the server')
    expect(text).toContain('[redacted]')
    assertClean()
  })

  it('on an echoed token that has no wfp_ prefix, so only the exact-match scrub can catch it', async () => {
    const plain = 'tok-9f8e7d6c'
    pointTenantAt(db, tenantId, url, plain)
    const echo = `rejected credential ${plain} for ${url}`
    vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
      const id = (JSON.parse(String(init?.body)) as { id: number }).id
      return Promise.resolve(
        new Response(
          JSON.stringify({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: echo }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
    })
    const toolError = await failure(() => client.fetchAccountsRaw(db, tenantId))
    expect(toolError).toContain('failed on the server')

    // The same echo in a JSON-RPC error and an HTTP error body.
    vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
      const id = (JSON.parse(String(init?.body)) as { id: number }).id
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: echo } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    })
    await failure(() => client.fetchAccountsRaw(db, tenantId))

    const everything = [...logged.lines, ...messages].join('\n')
    expect(everything).not.toContain(plain)
    expect(everything).not.toContain('9f8e7d6c')
    expect(everything).not.toContain(url)
  })

  it('on a server that echoes them in a JSON-RPC error and an HTTP error', async () => {
    let n = 0
    vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
      const id = (JSON.parse(String(init?.body)) as { id: number }).id
      const echo = `${TEST_PAT} ${url} ${host}`
      n += 1
      return Promise.resolve(
        n === 1
          ? new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: echo } }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          : new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: echo } }), {
              status: 502,
              headers: { 'content-type': 'application/json' },
            }),
      )
    })
    await failure(() => client.fetchAccountsRaw(db, tenantId))
    client.resetWealthfolioSession()
    await failure(() => client.fetchAccountsRaw(db, tenantId))
    assertClean()
  })

  it('on a payload of the wrong shape that contains them as values', async () => {
    vi.stubGlobal('fetch', (_input: string | URL, init?: RequestInit) => {
      const id = (JSON.parse(String(init?.body)) as { id: number }).id
      return Promise.resolve(
        new Response(
          JSON.stringify({ jsonrpc: '2.0', id, result: { structuredContent: { accounts: [{ id: TEST_PAT, name: url, currency: 5 }] } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
    })
    const text = await failure(() => client.fetchAccountsRaw(db, tenantId))
    expect(text).toContain('unexpected shape')
    assertClean()
  })

  it('on a redirect to another host', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response(null, { status: 302, headers: { location: `https://elsewhere.example/${TEST_PAT}` } })),
    )
    await failure(() => client.fetchAccountsRaw(db, tenantId))
    assertClean()
  })

  it('on a bad configuration', async () => {
    pointTenantAt(db, tenantId, `${url}/?token=${TEST_PAT}`, TEST_PAT)
    await failure(() => client.fetchAccountsRaw(db, tenantId))
    pointTenantAt(db, tenantId, `http://user:${TEST_PAT}@${host}`, TEST_PAT)
    await failure(() => client.fetchAccountsRaw(db, tenantId))
    pointTenantAt(db, tenantId, url, `${TEST_PAT}\nx-evil: 1`)
    await failure(() => client.fetchAccountsRaw(db, tenantId))
    assertClean()
  })

  it('in a successful run, including every debug line', async () => {
    await client.fetchHealth(db, tenantId)
    await client.fetchAccountsRaw(db, tenantId)
    await client.fetchHoldingsRaw(db, tenantId, 'acc')
    client.resetWealthfolioSession()
    fake.setModes(['session-required'])
    await client.fetchCashBalancesRaw(db, tenantId)
    expect(logged.lines.length).toBeGreaterThan(0)
    assertClean()
  })

  it('in the probe report and its failure message, whatever broke', async () => {
    const reports = []
    fake.setModes(['writable-tool'])
    reports.push(await probeWealthfolio(db, tenantId))
    fake.setModes(['null-money'])
    reports.push(await probeWealthfolio(db, tenantId))
    fake.setModes(['bad-pat'])
    reports.push(await probeWealthfolio(db, tenantId))
    await fake.close()
    reports.push(await probeWealthfolio(db, tenantId))
    fake = await startFakeWealthfolio()

    const text = reports.flatMap((r) => [JSON.stringify(r), describeWealthfolioProbeFailure(r) ?? '']).join('\n')
    expect(reports.every((r) => r.status !== 'ok')).toBe(true)
    assertClean([text])
  })

  it('the sentinel scan itself works: it would catch a leak', () => {
    logged.lines.push(`oops ${TEST_PAT}`)
    expect(() => assertClean()).toThrow()
  })
})

describe('the probe never throws', () => {
  it('even when fetch itself throws synchronously', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error(`boom ${TEST_PAT} ${url}`)
    })
    const report = await probeWealthfolio(db, tenantId)
    expect(report.status).toBe('unreachable')
    assertClean([JSON.stringify(report)])
  })
})
