#!/usr/bin/env tsx
/**
 * A fake Wealthfolio MCP server, for tests and local dev without a real instance (#657).
 *
 * It replays the committed, synthetic captures in `test/fixtures/wealthfolio/` and
 * nothing else: no amount, name or identifier in a reply is invented here. What this file
 * adds is only the HTTP and JSON-RPC plumbing around those captures, and a handful of
 * switches that make it misbehave in the ways the adapter has to survive.
 *
 * Endpoints, the same two the adapter uses:
 *   POST /mcp              JSON-RPC: initialize, notifications/initialized, tools/list, tools/call
 *   GET  /api/v1/healthz   `ok`, no authentication
 *
 * Modes (combine freely; `FAKE_WEALTHFOLIO_MODE=session-required,sse` for the CLI):
 *   sessionless       default. Answers sessionless 2026-07-28 calls, and also accepts a session.
 *   session-required  rejects a call without a valid `mcp-session-id` (HTTP 400, or 404 for
 *                     an unknown id), which is what makes the client fall back. NOT
 *                     captured from a real server: see the fallback note in client.ts.
 *   writable-tool     `tools/list` has one tool without `readOnlyHint`.
 *   null-money        holdings, cash, allocation and history replay the null-money captures.
 *   over-100          every `get_holdings` without an account replays the 109-row capture.
 *   history-501       every `get_valuation_history` replays the 501-day capture (400 rows).
 *   bad-pat           every `/mcp` request is answered 401.
 *   sse (default) / json     reply framing.
 *   streaming-endless every `/mcp` reply (and the healthz) is a 200 whose body is written
 *                     in chunks until the client disconnects; counted in `disconnects`.
 *   huge-length       every `/mcp` reply declares a `content-length` above any sane cap
 *                     and sends one byte, then waits; the client must not wait for the rest.
 *   text-only         drop `structuredContent`, keeping the double-encoded `content[0].text`.
 *   accounts-set      the coherent per-account set (#657 PR-4C, captures named `*accounts-set*`).
 *                     A `tools/call` whose arguments exactly match one of those captures gets
 *                     it; any other call falls through to the normal lookup below. Those
 *                     captures are never served in any other mode.
 *
 * Run: `npm run fake:wealthfolio`. Port defaults to 4334, override with
 * `FAKE_WEALTHFOLIO_PORT`. Any non-empty bearer token is accepted unless `pat` is set.
 */
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const FIXTURES = join(import.meta.dirname, '..', '..', 'test', 'fixtures', 'wealthfolio')

export const FAKE_MODES = [
  'sessionless',
  'session-required',
  'writable-tool',
  'null-money',
  'over-100',
  'history-501',
  'bad-pat',
  'sse',
  'json',
  'text-only',
  'streaming-endless',
  'huge-length',
  'accounts-set',
] as const
export type FakeMode = (typeof FAKE_MODES)[number]

export interface FakeOptions {
  readonly port?: number
  /** The only token accepted. Null or absent: any non-empty bearer token. */
  readonly pat?: string | null
  readonly modes?: readonly FakeMode[]
}

export interface RecordedRequest {
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  /** `initialize`, `tools/call`, ... or null for a GET. */
  readonly rpcMethod: string | null
  readonly tool: string | null
  readonly args: unknown
}

export interface FakeWealthfolio {
  readonly url: string
  readonly requests: RecordedRequest[]
  /** Answer the next `count` `/mcp` POSTs with this HTTP status instead. */
  failNext(status: number, count?: number): void
  /** Forget every issued session id: the next call on an old id is "unknown session". */
  expireSessions(): void
  setModes(modes: readonly FakeMode[]): void
  /** How many responses the client abandoned before the server finished them. */
  readonly disconnects: number
  /** Resolves once `disconnects` is at least `count`. No polling, no sleep. */
  untilDisconnects(count: number): Promise<void>
  /** Safe to call more than once. */
  close(): Promise<void>
}

interface Capture {
  readonly name: string
  readonly tool: string | null
  readonly args: Record<string, unknown>
  readonly result: unknown
}

type Json = Record<string, unknown>

function readJson(name: string): Json {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as Json
}

const pick = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((acc, key) => (acc as Json | undefined)?.[key], value)

/** Every `tools/call` capture, indexed once at start-up. */
function loadCaptures(): Capture[] {
  return readdirSync(FIXTURES)
    .filter((name) => name.startsWith('mcp-tools-call-') && name.endsWith('.json'))
    .map((name) => {
      const file = readJson(name)
      const params = pick(file, 'request', 'body', 'params') as Json | undefined
      return {
        name: name.replace(/^mcp-tools-call-/, '').replace(/\.json$/, ''),
        tool: typeof params?.['name'] === 'string' ? params['name'] : null,
        args: (params?.['arguments'] as Json | undefined) ?? {},
        result: pick(file, 'response', 'body', 'result'),
      }
    })
}

/** Captures of the `accounts-set` family (#657 PR-4C). Only the `accounts-set` mode serves them. */
const ACCOUNTS_SET = 'accounts-set'
const isAccountsSet = (c: Capture): boolean => c.name.includes(ACCOUNTS_SET)

const sameArgs = (a: Json, b: Json): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  return [...keys].every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]))
}

/** Reads a request body as text. */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

export async function startFakeWealthfolio(options: FakeOptions = {}): Promise<FakeWealthfolio> {
  const captures = loadCaptures()
  const byName = (name: string): Capture => {
    const found = captures.find((c) => c.name === name)
    if (found === undefined) throw new Error(`fixture ${name} is missing`)
    return found
  }
  /**
   * A capture made with exactly these arguments. The edge-case captures share arguments
   * with the clean ones (every all-accounts `get_holdings` is `{viewMode: 'table'}`), so
   * they are only eligible when their mode is switched on, never by accident of order.
   */
  const EDGE = /null-money|incomplete-valuation|over-100/
  const exact = (tool: string, args: Json): Capture | undefined =>
    captures.find((c) => c.tool === tool && !EDGE.test(c.name) && !isAccountsSet(c) && sameArgs(c.args, args))
  /** The `accounts-set` capture with exactly these arguments, if the mode is on. */
  const accountsSetExact = (tool: string, args: Json): Capture | undefined =>
    captures.find((c) => c.tool === tool && isAccountsSet(c) && sameArgs(c.args, args))

  const toolsListResult = pick(readJson('mcp-tools-list.json'), 'response', 'body', 'result') as Json
  const sessionlessToolsListResult = pick(
    readJson('mcp-sessionless-2026-07-28-tools-list.json'),
    'response',
    'body',
    'result',
  ) as Json
  const initializeResult = pick(readJson('mcp-initialize.json'), 'response', 'body', 'result') as Json
  const writeDenied = pick(readJson('mcp-negative-write-tool-denied.json'), 'response', 'body', 'result')
  const noAuthBody = pick(readJson('mcp-negative-no-auth.json'), 'response', 'body') as Json

  let modes = new Set<FakeMode>(options.modes ?? [])
  const sessions = new Set<string>()
  const requests: RecordedRequest[] = []
  let failures: { status: number; left: number } | null = null
  let disconnects = 0
  let closing: Promise<void> | undefined
  const disconnectWaiters: { count: number; resolve: () => void }[] = []
  const noteDisconnect = (): void => {
    disconnects += 1
    for (const waiter of disconnectWaiters.splice(0)) {
      if (disconnects >= waiter.count) waiter.resolve()
      else disconnectWaiters.push(waiter)
    }
  }

  /** Writes a body that never ends, until the client goes away. */
  function streamForever(res: ServerResponse): void {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = Buffer.alloc(64 * 1024, 0x20)
    let open = true
    const pump = (): void => {
      while (open) {
        if (!res.write(chunk)) {
          res.once('drain', pump)
          return
        }
      }
    }
    res.once('close', () => {
      if (!open) return
      open = false
      noteDisconnect()
    })
    pump()
  }

  /** The capture that answers this call, by mode and arguments. */
  function answer(tool: string, args: Json): unknown {
    if (modes.has('accounts-set')) {
      const setAnswer = accountsSetExact(tool, args)
      if (setAnswer !== undefined) return setAnswer.result
    }
    const nullMoney = modes.has('null-money')
    const hasAccount = typeof args['accountId'] === 'string'
    const direct = exact(tool, args)?.result

    switch (tool) {
      case 'get_accounts':
        return byName('get_accounts').result
      case 'get_holdings':
        if (modes.has('over-100') && !hasAccount) return byName('get_holdings-over-100').result
        if (nullMoney) {
          return byName(hasAccount ? 'get_holdings-null-money' : 'get_holdings-null-money-all-accounts').result
        }
        // No clean all-accounts capture exists (the only one is the 109-row cap case), so
        // an all-accounts read replays the priced multi-class account.
        return direct ?? byName(hasAccount ? 'get_holdings' : 'get_holdings-all-classes').result
      case 'get_asset':
        return direct ?? byName(nullMoney ? 'get_asset-null-money-latest-quote' : 'get_asset').result
      case 'get_asset_allocation':
        if (nullMoney) return byName('get_asset_allocation-incomplete-valuation').result
        return direct ?? byName('get_asset_allocation').result
      case 'get_asset_taxonomy_assignments':
        return direct ?? byName('get_asset_taxonomy_assignments-unknown-asset').result
      case 'get_cash_balances':
        if (nullMoney) return byName('get_cash_balances-null-base-total').result
        return direct ?? byName('get_cash_balances').result
      case 'get_valuation_history':
        if (modes.has('history-501')) return byName('get_valuation_history').result
        if (nullMoney) return byName('get_valuation_history-null-money').result
        return direct ?? byName('get_valuation_history-straddling-first-activity').result
      case 'get_performance':
        return byName('get_performance').result
      case 'commit_account_change':
        return writeDenied
      default:
        return undefined
    }
  }

  function toolsList(sessionless: boolean): Json {
    const base = sessionless ? sessionlessToolsListResult : toolsListResult
    if (!modes.has('writable-tool')) return base
    const tools = (base['tools'] as Json[]).map((tool, index) =>
      index === 0 ? { ...tool, annotations: { title: tool['title'] } } : tool,
    )
    return { ...base, tools }
  }

  function shape(result: unknown): unknown {
    if (!modes.has('text-only')) return result
    if (result === null || typeof result !== 'object') return result
    const { structuredContent: _dropped, ...rest } = result as Json
    return rest
  }

  function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const json = JSON.stringify(body)
    if (modes.has('json') && !modes.has('sse')) {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(json)
      return
    }
    // The server's own framing: an empty priming event, then the message.
    const frame = `data: \nid: 0\nretry: 3000\n\ndata: ${json}\n\n`
    res.writeHead(status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...headers })
    res.end(frame)
  }

  const rpcError = (id: unknown, code: number, message: string): Json => ({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message },
  })

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req)
    let body: Json = {}
    try {
      body = JSON.parse(raw) as Json
    } catch {
      // answered below as a parse error
    }
    const rpcMethod = typeof body['method'] === 'string' ? body['method'] : null
    const params = (body['params'] as Json | undefined) ?? {}
    const tool = rpcMethod === 'tools/call' && typeof params['name'] === 'string' ? params['name'] : null
    const args = (params['arguments'] as Json | undefined) ?? {}
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[key] = value
    }
    requests.push({ method: 'POST', path: '/mcp', headers, rpcMethod, tool, args })

    if (modes.has('streaming-endless')) {
      streamForever(res)
      return
    }
    if (modes.has('huge-length')) {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(64 * 1024 * 1024) })
      res.write(' ')
      res.once('close', noteDisconnect)
      return
    }

    if (failures !== null && failures.left > 0) {
      failures.left -= 1
      res.writeHead(failures.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(rpcError(null, -32000, 'forced failure')))
      return
    }

    const bearer = /^Bearer (.+)$/.exec(headers['authorization'] ?? '')?.[1]
    const expected = options.pat ?? null
    if (modes.has('bad-pat') || bearer === undefined || (expected !== null && bearer !== expected)) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify(noAuthBody))
      return
    }

    if (rpcMethod === null) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify(rpcError(null, -32700, 'Parse error')))
      return
    }

    const id = body['id']
    const sessionId = headers['mcp-session-id']
    const sessionless = headers['mcp-protocol-version'] === '2026-07-28'

    if (rpcMethod === 'initialize') {
      const issued = randomUUID()
      sessions.add(issued)
      send(res, 200, { jsonrpc: '2.0', id, result: initializeResult }, { 'mcp-session-id': issued })
      return
    }

    if (modes.has('session-required')) {
      if (sessionId === undefined) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(rpcError(null, -32000, 'Bad Request: no valid session ID provided')))
        return
      }
      if (!sessions.has(sessionId)) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify(rpcError(null, -32001, 'Session not found')))
        return
      }
    }

    if (rpcMethod === 'notifications/initialized') {
      res.writeHead(202)
      res.end()
      return
    }

    if (rpcMethod === 'tools/list') {
      send(res, 200, { jsonrpc: '2.0', id, result: toolsList(sessionless) })
      return
    }

    if (rpcMethod === 'tools/call' && tool !== null) {
      const result = answer(tool, args)
      if (result === undefined) {
        send(res, 200, rpcError(id, -32602, `unknown tool: ${tool}`))
        return
      }
      const withId = { jsonrpc: '2.0', id, result: shape(result) }
      send(res, 200, withId)
      return
    }

    send(res, 200, rpcError(id, -32601, 'Method not found'))
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0] ?? '/'
      try {
        if (req.method === 'GET' && path === '/api/v1/healthz') {
          requests.push({ method: 'GET', path, headers: {}, rpcMethod: null, tool: null, args: null })
          if (modes.has('streaming-endless')) {
            streamForever(res)
            return
          }
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('ok')
          return
        }
        if (req.method === 'POST' && path === '/mcp') {
          await handleMcp(req, res)
          return
        }
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 404, message: 'not found' }))
      } catch {
        res.writeHead(500)
        res.end()
      }
    })()
  })

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    failNext(status, count = 1) {
      failures = { status, left: count }
    },
    expireSessions() {
      sessions.clear()
    },
    setModes(next) {
      modes = new Set(next)
    },
    get disconnects() {
      return disconnects
    },
    untilDisconnects(count) {
      if (disconnects >= count) return Promise.resolve()
      return new Promise<void>((resolve) => disconnectWaiters.push({ count, resolve }))
    },
    close: () => {
      closing ??= new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
      return closing
    },
  }
}

function parseModes(value: string | undefined): FakeMode[] {
  const wanted = (value ?? '').split(',').map((m) => m.trim()).filter(Boolean)
  const unknown = wanted.filter((m) => !(FAKE_MODES as readonly string[]).includes(m))
  if (unknown.length > 0) throw new Error(`unknown FAKE_WEALTHFOLIO_MODE value(s): ${unknown.join(', ')}`)
  return wanted as FakeMode[]
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const modes = parseModes(process.env['FAKE_WEALTHFOLIO_MODE'])
  const fake = await startFakeWealthfolio({
    port: Number(process.env['FAKE_WEALTHFOLIO_PORT'] ?? 4334),
    modes,
  })
  process.stdout.write(`\nFake Wealthfolio listening on ${fake.url}\n`)
  process.stdout.write(`modes: ${modes.length > 0 ? modes.join(', ') : 'sessionless (default)'}\n`)
  process.stdout.write('Any non-empty bearer token is accepted. Press Ctrl-C to stop.\n')
}
