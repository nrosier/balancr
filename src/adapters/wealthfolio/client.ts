/**
 * All Wealthfolio HTTP lives in this one file (#657).
 *
 * Balancr reads Wealthfolio through its MCP endpoint (`POST {url}/mcp`) with a read-only
 * personal access token, speaking raw JSON-RPC. There is no `@modelcontextprotocol/sdk`:
 * the SDK would bring a client that can call any tool the server offers, and the point of
 * this file is the opposite.
 *
 * **Nothing here may write to Wealthfolio, and the shape of this module is what says so.**
 *
 *  - There are exactly two `fetch(` call sites. One is `POST {url}/mcp`, the other is the
 *    unauthenticated `GET {url}/api/v1/healthz`. Both paths are constants in this file.
 *  - No exported function takes a path, a URL, an HTTP method, a JSON-RPC method or a
 *    tool name. The exports are one typed function per tool, with typed arguments; the
 *    tool and the JSON-RPC method are internal values drawn from `allowlist.ts`, checked
 *    by the compiler and again at runtime immediately before a request is built.
 *  - Eight tools, all read-only: `get_accounts`, `get_holdings`, `get_asset`,
 *    `get_asset_allocation`, `get_asset_taxonomy_assignments`, `get_cash_balances`,
 *    `get_valuation_history`, `get_performance`. Four JSON-RPC methods: `initialize`,
 *    `notifications/initialized`, `tools/list`, `tools/call`.
 *  - `probe.ts` fails closed when the server lists any tool without `readOnlyHint: true`.
 *
 * `test/unit/wealthfolio-guard.test.ts` is the tripwire under all of that.
 *
 * ## Protocol
 *
 * The server speaks two dialects, and the client tries the newer one first.
 *
 *  1. **Sessionless, protocol 2026-07-28.** Every request is self-contained: headers
 *     `mcp-protocol-version`, `mcp-method` (and `mcp-name` for `tools/call`) and a `_meta`
 *     object in `params`. No `initialize`, no session id.
 *  2. **Session, protocol 2025-03-26.** `initialize`, then `notifications/initialized`,
 *     then every call carries `mcp-session-id` and `mcp-protocol-version`.
 *
 * **Fallback trigger (not in any fixture, so deliberately conservative).** The captures
 * show a server that accepts both, never one that refuses the first. A sessionless
 * request is therefore taken as *rejected*, and the session handshake is tried, only when
 * the reply is HTTP 400, 404 or 406, or a JSON-RPC error whose message mentions
 * `protocol`, `session` or `initialize`. Anything else (401, 403, 5xx, a tool error, a
 * redirect, a timeout) is reported as it is and never triggers a downgrade, so a wrong
 * token or an outage cannot be mistaken for a protocol mismatch. The fallback is decided
 * once per tenant and cached; if the session retry also fails, the cached mode is dropped
 * so the next call decides again.
 *
 * A 401, or in session mode a 404 or a reply naming the session, is treated as an expired
 * session: the tenant's state is dropped and the call is repeated ONCE, then reported.
 *
 * Session state is per tenant and is keyed to a fingerprint of the URL and token. A
 * different host or a different token is a different fingerprint, so one tenant's session
 * can never answer for another's and an edited setting cannot keep using the old session.
 *
 * ## What never leaves this file
 *
 * The token, the URL (host, path, query) and response bodies are never logged and never
 * put in an error message. Errors carry fixed text, a status code, a tool name and, for a
 * server-side failure, the server's own one-line message with the token and URL scrubbed
 * and the length capped. Requests do not follow redirects: a `Location` is not a place
 * the token should be sent.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Db } from '../../db/index.ts'
import { resolvedIntegrations } from '../../db/tenant-integrations.ts'
import { withScopedHost } from '../../egress.ts'
import { logger } from '../../logger.ts'
import {
  assertAllowedRpcMethod,
  assertAllowedTool,
  type RpcMethod,
  type ToolName,
} from './allowlist.ts'
import {
  WealthfolioError,
  accountsResultSchema,
  allocationResultSchema,
  assetResultSchema,
  cashBalancesResultSchema,
  holdingsResultSchema,
  performanceResultSchema,
  rpcMessageSchema,
  taxonomyAssignmentsResultSchema,
  toolCallResultSchema,
  toolsListSchema,
  valuationHistoryResultSchema,
  type PerformancePeriod,
  PERFORMANCE_PERIODS,
  type RpcMessage,
  type WealthfolioAccounts,
  type WealthfolioAllocation,
  type WealthfolioAsset,
  type WealthfolioCashBalances,
  type WealthfolioHoldings,
  type WealthfolioPerformance,
  type WealthfolioTaxonomyAssignments,
  type WealthfolioToolList,
  type WealthfolioValuationHistory,
} from './types.ts'

const log = logger.child({ module: 'wealthfolio' })

/** A hung upstream must not hang the nightly job for ever. */
const REQUEST_TIMEOUT_MS = 20_000

/** The two paths this adapter ever requests. Fixed; nothing builds a path from input. */
const MCP_PATH = '/mcp'
const HEALTH_PATH = '/api/v1/healthz'

const SESSIONLESS_VERSION = '2026-07-28'
const SESSION_VERSION = '2025-03-26'
const CLIENT_INFO = { name: 'balancr', version: '1' } as const

/**
 * The most reply body, in bytes, this adapter will read: 4 MiB.
 *
 * Sized for the biggest honest answer, which is 100 holdings or 400 history points (the
 * tools' own caps, see below) at a few hundred bytes a row, so tens of kilobytes; 4 MiB
 * leaves two orders of magnitude of headroom. Anything larger is a malfunction or a hostile
 * server, and is refused as `tooLarge` without ever being held in memory in full: see
 * `readCappedText`.
 */
const MAX_REPLY_BYTES = 4 * 1024 * 1024

/** Longest server-side message that is passed on. */
const MAX_MESSAGE_CHARS = 300

/** `get_holdings` returns at most this many rows. See `isHoldingsCapped`. */
export const HOLDINGS_CAP = 100

/** `get_valuation_history` returns at most this many daily points. */
export const HISTORY_MAX_DAYS = 400

// ---------------------------------------------------------------------------
//  Connection and session state
// ---------------------------------------------------------------------------

/** What one call needs, resolved once so a concurrent settings edit cannot split it. */
interface Connection {
  /** `https://host[:port][/prefix]`, no trailing slash. Used to build the two URLs. */
  readonly base: string
  readonly token: string
  /** Hash of base and token: changes whenever the host or the token does. */
  readonly fingerprint: string
}

interface SessionState {
  readonly fingerprint: string
  readonly mode: 'sessionless' | 'session'
  readonly sessionId?: string
}

/**
 * Keyed by tenant, like Ghostfolio's token cache and for the same reason: each tenant has
 * its own Wealthfolio, and one tenant's session must never answer for another's.
 */
const sessions = new Map<string, SessionState>()

/** Drops cached protocol state: one tenant's, or every tenant's with no argument. */
export function resetWealthfolioSession(tenantId?: string): void {
  if (tenantId === undefined) {
    sessions.clear()
    return
  }
  sessions.delete(tenantId)
}

/** Which dialect this tenant is currently using, or null before the first call. */
export function wealthfolioProtocolMode(tenantId: string): 'sessionless' | 'session' | null {
  return sessions.get(tenantId)?.mode ?? null
}

function currentState(tenantId: string, fingerprint: string): SessionState | undefined {
  const state = sessions.get(tenantId)
  if (state === undefined) return undefined
  if (state.fingerprint !== fingerprint) {
    // Host or token changed since this state was made.
    sessions.delete(tenantId)
    return undefined
  }
  return state
}

function configError(message: string): WealthfolioError {
  return new WealthfolioError(message, MCP_PATH, 'config')
}

/** Visible ASCII only: keeps a stray newline from becoming a second header. */
const HEADER_SAFE = /^[\x21-\x7e]+$/

function connection(db: Db, tenantId: string, authenticated: boolean): Connection {
  const { url, token } = resolvedIntegrations(db, tenantId).wealthfolio
  if (url.trim() === '') throw configError('Wealthfolio has no URL configured for this tenant')
  if (authenticated && token === '') {
    throw configError('Wealthfolio has no access token configured for this tenant')
  }

  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    throw configError('the configured Wealthfolio URL is not a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw configError('the configured Wealthfolio URL must start with http:// or https://')
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw configError(
      'the configured Wealthfolio URL must not contain credentials, a query or a fragment',
    )
  }
  if (authenticated && !HEADER_SAFE.test(token)) {
    throw configError('the configured Wealthfolio access token contains characters a header cannot carry')
  }

  const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
  const fingerprint = createHash('sha256').update(`${base}\n${token}`).digest('hex')
  return { base, token, fingerprint }
}

/** The server's own words, made safe to put in an error: no token, no host, one short line. */
function scrub(text: string, conn: Connection): string {
  let out = text
  if (conn.token !== '') out = out.split(conn.token).join('[redacted]')
  out = out.split(conn.base).join('[redacted]')
  try {
    out = out.split(new URL(conn.base).host).join('[redacted]')
  } catch {
    // base was parsed once already; nothing to do.
  }
  // Any other credential-shaped string the server might echo: a bearer value, or a
  // Wealthfolio access-token prefix, whether or not it is the one we hold.
  out = out.replace(/\b(Bearer)\s+\S+/gi, '$1 [redacted]').replace(/\bwfp_\w+/g, '[redacted]')
  // eslint-disable-next-line no-control-regex
  out = out.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return out.length > MAX_MESSAGE_CHARS ? `${out.slice(0, MAX_MESSAGE_CHARS)}...` : out
}

// ---------------------------------------------------------------------------
//  The one POST, the one GET
// ---------------------------------------------------------------------------

/** What came back from one request, before anybody has decided what it means. */
interface Exchange {
  readonly status: number
  /** The JSON-RPC message answering this request, or null (202, or an unreadable body). */
  readonly message: RpcMessage | null
  readonly sessionId: string | null
}

let nextRequestId = 1

/** A network failure, named by kind of failure only: DNS and TLS messages carry hosts. */
function networkError(cause: unknown): WealthfolioError {
  let reason = 'request failed'
  if (cause instanceof Error) {
    const code = (cause.cause as { code?: unknown } | undefined)?.code
    reason =
      typeof code === 'string' && /^[A-Z0-9_]{3,40}$/.test(code)
        ? `request failed (${code})`
        : /^[A-Za-z]{3,40}$/.test(cause.name) && cause.name !== 'Error'
          ? `request failed (${cause.name})`
          : 'request failed'
  }
  return new WealthfolioError(`Wealthfolio ${reason}`, MCP_PATH, 'network')
}

function tooLarge(): WealthfolioError {
  // Fixed text: no body, no size from the server, nothing that could carry a secret.
  return new WealthfolioError('Wealthfolio sent an unreasonably large reply', MCP_PATH, 'tooLarge')
}

/**
 * Reads a reply body without ever holding more than `MAX_REPLY_BYTES` of it.
 *
 * A declared `content-length` above the cap is refused before a byte is read. Otherwise the
 * body is consumed chunk by chunk, counting bytes; the moment the count passes the cap the
 * reader is cancelled (which closes the connection) and `tooLarge` is thrown. A chunk that
 * would cross the cap is never decoded or appended. Decoding is streaming, so a multi-byte
 * character split across two chunks is intact.
 */
async function readCappedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_REPLY_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw tooLarge()
  }
  if (response.body === null) return ''

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let received = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    received += value.byteLength
    if (received > MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => {})
      throw tooLarge()
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/** Every JSON or SSE message in a reply body. Unparseable data is a protocol error. */
function decodeMessages(text: string, contentType: string): RpcMessage[] {
  const out: RpcMessage[] = []
  const take = (raw: unknown): void => {
    const items = Array.isArray(raw) ? raw : [raw]
    for (const item of items) {
      const parsed = rpcMessageSchema.safeParse(item)
      if (parsed.success) out.push(parsed.data)
    }
  }

  if (contentType.includes('text/event-stream')) {
    // Events are separated by a blank line. The server sends an empty priming event
    // (`data: `, `id`, `retry`) before the message; empty data is skipped.
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
      if (data.trim() === '') continue
      let raw: unknown
      try {
        raw = JSON.parse(data)
      } catch {
        throw new WealthfolioError('Wealthfolio sent an event that is not JSON', MCP_PATH, 'protocol')
      }
      take(raw)
    }
    return out
  }

  if (contentType.includes('json')) {
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      throw new WealthfolioError('Wealthfolio sent a body that is not JSON', MCP_PATH, 'protocol')
    }
    take(raw)
    return out
  }

  return out
}

/**
 * The only POST. `rpcMethod` is internal and allowlisted twice (type and runtime), and the
 * path is the constant above. Nothing here accepts a caller-supplied URL, method or tool.
 *
 * `expectId` is null for a notification, which has no reply body.
 */
async function postMcp(
  conn: Connection,
  rpcMethod: RpcMethod,
  params: Record<string, unknown> | undefined,
  extraHeaders: Record<string, string>,
  expectId: number | null,
): Promise<Exchange> {
  assertAllowedRpcMethod(rpcMethod)

  const body: Record<string, unknown> = { jsonrpc: '2.0', method: rpcMethod }
  if (expectId !== null) body['id'] = expectId
  if (params !== undefined) body['params'] = params

  let response: Response
  let text: string
  try {
    response = await fetch(`${conn.base}${MCP_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${conn.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      // A 3xx is reported, never followed: the token must not travel to a Location.
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    text = await readCappedText(response)
  } catch (error) {
    if (error instanceof WealthfolioError) throw error
    throw networkError(error)
  }

  const ok = response.status >= 200 && response.status < 300
  let messages: RpcMessage[] = []
  if (text !== '') {
    try {
      messages = decodeMessages(text, (response.headers.get('content-type') ?? '').toLowerCase())
    } catch (error) {
      // An unreadable error body is still just an error; an unreadable success is not.
      if (ok) throw error
    }
  }
  // An error reply (a 401 body has `id: null`) is matched leniently; a success must match.
  const message =
    expectId === null
      ? (messages[0] ?? null)
      : (messages.find((m) => m.id === expectId) ?? (ok ? null : (messages[0] ?? null)))

  return { status: response.status, message, sessionId: response.headers.get('mcp-session-id') }
}

/**
 * Turns an exchange into a result, or the right error. `inSession` makes a 404 or a reply
 * naming the session an expired session rather than a plain failure.
 */
class ExpiredSessionError extends WealthfolioError {}

function interpret(
  ex: Exchange,
  label: string,
  conn: Connection,
  inSession: boolean,
): unknown {
  const detail =
    ex.message?.error?.message !== undefined ? ` (${scrub(ex.message.error.message, conn)})` : ''

  if (ex.status >= 300 && ex.status < 400) {
    throw new WealthfolioError(
      `${label} was redirected (HTTP ${ex.status}); use the final URL of Wealthfolio, ` +
        'redirects are not followed',
      label,
      'redirect',
      ex.status,
    )
  }
  if (ex.status === 401 || ex.status === 403) {
    throw new WealthfolioError(
      `${label} was refused (HTTP ${ex.status}): the access token is invalid, expired or ` +
        `lacks a scope${detail}`,
      label,
      'auth',
      ex.status,
    )
  }
  if (inSession && (ex.status === 404 || /session/i.test(ex.message?.error?.message ?? ''))) {
    throw new ExpiredSessionError(
      `${label}: the Wealthfolio session is no longer valid (HTTP ${ex.status})`,
      label,
      'http',
      ex.status,
    )
  }
  if (ex.status < 200 || ex.status >= 300) {
    throw new WealthfolioError(`${label} returned HTTP ${ex.status}${detail}`, label, 'http', ex.status)
  }
  if (ex.message === null) {
    if (ex.status === 202 || ex.status === 204) return undefined
    throw new WealthfolioError(`${label} did not return a JSON-RPC reply`, label, 'protocol', ex.status)
  }
  if (ex.message.error !== undefined) {
    throw new WealthfolioError(
      `${label} failed with JSON-RPC error ${String(ex.message.error.code ?? '?')}${detail}`,
      label,
      'rpc',
    )
  }
  return ex.message.result
}

/** See the file comment for why these statuses and this wording, and not others. */
const REJECTION_STATUSES = new Set([400, 404, 406])
const REJECTION_TEXT = /protocol|session|initiali[sz]/i

function isSessionlessRejection(ex: Exchange): boolean {
  if (REJECTION_STATUSES.has(ex.status)) return true
  const message = ex.message?.error?.message
  return typeof message === 'string' && REJECTION_TEXT.test(message)
}

function sessionlessMeta(): Record<string, unknown> {
  return {
    'io.modelcontextprotocol/protocolVersion': SESSIONLESS_VERSION,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
  }
}

async function sendSessionless(
  conn: Connection,
  rpcMethod: RpcMethod,
  params: Record<string, unknown>,
  tool: ToolName | null,
): Promise<Exchange> {
  const headers: Record<string, string> = {
    'mcp-protocol-version': SESSIONLESS_VERSION,
    'mcp-method': rpcMethod,
  }
  if (tool !== null) headers['mcp-name'] = tool
  return postMcp(conn, rpcMethod, { ...params, _meta: sessionlessMeta() }, headers, nextRequestId++)
}

async function sendInSession(
  conn: Connection,
  state: SessionState,
  rpcMethod: RpcMethod,
  params: Record<string, unknown>,
): Promise<Exchange> {
  return postMcp(
    conn,
    rpcMethod,
    params,
    {
      'mcp-protocol-version': SESSION_VERSION,
      ...(state.sessionId === undefined ? {} : { 'mcp-session-id': state.sessionId }),
    },
    nextRequestId++,
  )
}

/** `initialize` then `notifications/initialized`; returns the new session id. */
async function handshake(conn: Connection): Promise<string> {
  const label = `${MCP_PATH} initialize`
  const init = await postMcp(
    conn,
    'initialize',
    { protocolVersion: SESSION_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    {},
    nextRequestId++,
  )
  const result = interpret(init, label, conn, false)

  const negotiated = (result as { protocolVersion?: unknown } | null | undefined)?.protocolVersion
  if (negotiated !== SESSION_VERSION) {
    throw new WealthfolioError(
      `${label}: Wealthfolio did not accept protocol ${SESSION_VERSION}`,
      label,
      'protocol',
    )
  }
  const sessionId = init.sessionId
  if (sessionId === null || !HEADER_SAFE.test(sessionId) || sessionId.length > 256) {
    throw new WealthfolioError(`${label}: Wealthfolio did not issue a usable session id`, label, 'protocol')
  }

  const note = await postMcp(
    conn,
    'notifications/initialized',
    undefined,
    { 'mcp-protocol-version': SESSION_VERSION, 'mcp-session-id': sessionId },
    null,
  )
  interpret(note, `${MCP_PATH} notifications/initialized`, conn, false)
  return sessionId
}

/** One attempt, in whichever dialect this tenant is in (deciding it if it is not decided). */
async function attempt(
  conn: Connection,
  tenantId: string,
  rpcMethod: RpcMethod,
  params: Record<string, unknown>,
  tool: ToolName | null,
  label: string,
): Promise<unknown> {
  const state = currentState(tenantId, conn.fingerprint)

  if (state?.mode === 'session') {
    return interpret(await sendInSession(conn, state, rpcMethod, params), label, conn, true)
  }
  if (state?.mode === 'sessionless') {
    return interpret(await sendSessionless(conn, rpcMethod, params, tool), label, conn, false)
  }

  // Undecided: sessionless first.
  const first = await sendSessionless(conn, rpcMethod, params, tool)
  if (!isSessionlessRejection(first)) {
    const result = interpret(first, label, conn, false)
    sessions.set(tenantId, { fingerprint: conn.fingerprint, mode: 'sessionless' })
    log.debug({ mode: 'sessionless' }, 'Wealthfolio protocol mode decided')
    return result
  }

  log.debug({ status: first.status }, 'Wealthfolio rejected a sessionless call; using a session')
  try {
    const sessionId = await handshake(conn)
    const next: SessionState = { fingerprint: conn.fingerprint, mode: 'session', sessionId }
    sessions.set(tenantId, next)
    return interpret(await sendInSession(conn, next, rpcMethod, params), label, conn, true)
  } catch (error) {
    // Do not keep a mode that has not produced a good answer.
    sessions.delete(tenantId)
    throw error
  }
}

function isExpired(error: unknown): boolean {
  return (
    error instanceof ExpiredSessionError ||
    (error instanceof WealthfolioError && error.kind === 'auth' && error.status === 401)
  )
}

/**
 * The request core: scoped egress, one connection read, and at most one re-initialise.
 * `rpcMethod` and `tool` are internal; both are checked again here before any request.
 */
async function invoke(
  db: Db,
  tenantId: string,
  rpcMethod: RpcMethod,
  params: Record<string, unknown>,
  tool: ToolName | null,
): Promise<{ result: unknown; conn: Connection }> {
  assertAllowedRpcMethod(rpcMethod)
  if (tool !== null) assertAllowedTool(tool)

  const conn = connection(db, tenantId, true)
  const label = tool === null ? `${MCP_PATH} ${rpcMethod}` : `${MCP_PATH} ${rpcMethod} ${tool}`

  const result = await withScopedHost(conn.base, async () => {
    try {
      return await attempt(conn, tenantId, rpcMethod, params, tool, label)
    } catch (error) {
      if (!isExpired(error)) throw error
      // One re-initialise, then stop: a second 401 is a wrong token, not a stale session.
      log.debug({ tool: tool ?? undefined }, 'Wealthfolio session rejected; re-initialising once')
      sessions.delete(tenantId)
      return await attempt(conn, tenantId, rpcMethod, params, tool, label)
    }
  })
  return { result, conn }
}

/** `tools/call` for one allowlisted tool, unwrapped to its payload. */
async function callTool(
  db: Db,
  tenantId: string,
  tool: ToolName,
  args: Record<string, unknown>,
): Promise<unknown> {
  assertAllowedTool(tool)
  const label = `${MCP_PATH} tools/call ${tool}`
  const { result, conn } = await invoke(db, tenantId, 'tools/call', { name: tool, arguments: args }, tool)
  return unwrapToolResult(result, label, conn)
}

/**
 * The payload of a `tools/call` result: `structuredContent` when present, else the JSON in
 * `content[0].text` (the server double-encodes it there). `isError: true` becomes an error
 * carrying the server's message and nothing from the request.
 */
function unwrapToolResult(result: unknown, label: string, conn: Connection): unknown {
  const parsed = toolCallResultSchema.safeParse(result)
  if (!parsed.success) {
    throw new WealthfolioError(`${label} returned an unexpected result envelope`, label, 'protocol')
  }
  const { content, structuredContent, isError } = parsed.data
  const text = content?.[0]?.text

  if (isError === true) {
    // The server's own sentence, scrubbed of the token and host and capped. It describes
    // the failure ("allocation valuation is incomplete"); it is not the request.
    throw new WealthfolioError(
      `${label} failed on the server: ${text === undefined || text.trim() === '' ? 'no message' : scrub(text, conn)}`,
      label,
      'tool',
    )
  }
  if (structuredContent !== undefined && structuredContent !== null) return structuredContent
  if (typeof text !== 'string') {
    throw new WealthfolioError(`${label} returned no content`, label, 'protocol')
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new WealthfolioError(`${label} returned content that is not JSON`, label, 'protocol')
  }
}

/** Parses a payload, naming the tool so a shape change is legible. Never echoes values. */
function parse<T>(label: string, schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw)
  if (!result.success) {
    const detail = z.prettifyError(result.error)
    throw new WealthfolioError(
      `${label} returned an unexpected shape; Wealthfolio's MCP tools may have changed:\n` +
        (detail.length > 1500 ? `${detail.slice(0, 1500)}...` : detail),
      label,
      'shape',
    )
  }
  return result.data
}

const toolLabel = (tool: ToolName): string => `${MCP_PATH} tools/call ${tool}`

// ---------------------------------------------------------------------------
//  Argument checks
// ---------------------------------------------------------------------------

function refused(message: string): WealthfolioError {
  return new WealthfolioError(`refused: ${message}`, MCP_PATH, 'refused')
}

function idArg(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || !/^[\x21-\x7e]+$/.test(value)) {
    throw refused(`${name} is not a usable identifier`)
  }
  return value
}

const DAY_MS = 86_400_000

function dayNumber(value: unknown, name: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw refused(`${name} must be a YYYY-MM-DD date`)
  }
  const t = Date.parse(`${value}T00:00:00Z`)
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== value) {
    throw refused(`${name} is not a real calendar date`)
  }
  return t / DAY_MS
}

// ---------------------------------------------------------------------------
//  Typed per-tool reads
// ---------------------------------------------------------------------------

/** Unauthenticated liveness check: `GET {url}/api/v1/healthz`. The only GET. */
export async function fetchHealth(db: Db, tenantId: string): Promise<void> {
  const conn = connection(db, tenantId, false)
  const label = HEALTH_PATH
  await withScopedHost(conn.base, async () => {
    let response: Response
    try {
      response = await fetch(`${conn.base}${HEALTH_PATH}`, {
        method: 'GET',
        headers: { accept: 'text/plain, application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      // Only the status matters: do not read, and so do not buffer, whatever it says.
      await response.body?.cancel()
    } catch (error) {
      throw networkError(error)
    }
    if (response.status >= 300 && response.status < 400) {
      throw new WealthfolioError(
        `${label} was redirected (HTTP ${response.status}); use the final URL of Wealthfolio`,
        label,
        'redirect',
        response.status,
      )
    }
    if (!response.ok) {
      throw new WealthfolioError(`${label} returned HTTP ${response.status}`, label, 'http', response.status)
    }
  })
}

/** `tools/list`, for the probe's read-only check. Not paged: a `nextCursor` is reported. */
export async function listTools(db: Db, tenantId: string): Promise<WealthfolioToolList> {
  const label = `${MCP_PATH} tools/list`
  return parse(label, toolsListSchema, (await invoke(db, tenantId, 'tools/list', {}, null)).result)
}

/**
 * Accounts. The tool's own defaults hide inactive and archived accounts; pass the flags
 * to see them. Each row says `isActive` and `isArchived` either way.
 */
export async function fetchAccountsRaw(
  db: Db,
  tenantId: string,
  options: { includeHidden?: boolean; includeArchived?: boolean } = {},
): Promise<WealthfolioAccounts> {
  const args: Record<string, unknown> = {}
  if (options.includeHidden === true) args['includeHidden'] = true
  if (options.includeArchived === true) args['includeArchived'] = true
  return parse(toolLabel('get_accounts'), accountsResultSchema, await callTool(db, tenantId, 'get_accounts', args))
}

/**
 * Holdings, as the `table` view. `accountId` null means every account, which Wealthfolio
 * caps at 100 rows; read per account instead and check `isHoldingsCapped` on each answer.
 * Cash is not in this list (`get_cash_balances`). Money may be null: see `types.ts`.
 */
export async function fetchHoldingsRaw(
  db: Db,
  tenantId: string,
  accountId: string | null,
): Promise<WealthfolioHoldings> {
  const args: Record<string, unknown> = { viewMode: 'table' }
  if (accountId !== null) args['accountId'] = idArg(accountId, 'accountId')
  return parse(toolLabel('get_holdings'), holdingsResultSchema, await callTool(db, tenantId, 'get_holdings', args))
}

/**
 * True when a `get_holdings` answer may be missing positions.
 *
 * Not `truncated`: that flag is also set when only cash rows were left out (a four-row
 * account reports `truncated: true` with three rows returned). The cap is 100 returned
 * rows, so 100 or more means "there may be more" and the caller must not trust it.
 */
export function isHoldingsCapped(holdings: WealthfolioHoldings): boolean {
  return holdings.holdings.length >= HOLDINGS_CAP
}

/** One asset by its Wealthfolio asset id, for its ISIN and latest quote. */
export async function fetchAssetRaw(db: Db, tenantId: string, assetId: string): Promise<WealthfolioAsset> {
  const args = { assetId: idArg(assetId, 'assetId') }
  return parse(toolLabel('get_asset'), assetResultSchema, await callTool(db, tenantId, 'get_asset', args))
}

/**
 * Allocation by asset class (`groupBy: class`, the only grouping Balancr uses).
 * `categoryId` drills into one class and lists its holdings; it needs a category id taken
 * from an earlier allocation answer. When any holding is unpriced the server answers with
 * a tool error rather than partial numbers, and that error is thrown.
 */
export async function fetchAllocationRaw(
  db: Db,
  tenantId: string,
  options: { accountId?: string; categoryId?: string } = {},
): Promise<WealthfolioAllocation> {
  const args: Record<string, unknown> = { groupBy: 'class' }
  if (options.accountId !== undefined) args['accountId'] = idArg(options.accountId, 'accountId')
  if (options.categoryId !== undefined) {
    args['taxonomyId'] = 'asset_classes'
    args['categoryId'] = idArg(options.categoryId, 'categoryId')
  }
  return parse(
    toolLabel('get_asset_allocation'),
    allocationResultSchema,
    await callTool(db, tenantId, 'get_asset_allocation', args),
  )
}

/**
 * The class assignments of one asset. `assetQuery` is an asset id, ticker or name. The
 * class taxonomy is `asset_classes`; the answer also carries `instrument_type`. An asset
 * with no assignments gives `assignments: []`, and an unknown one is a tool error.
 */
export async function fetchTaxonomyAssignmentsRaw(
  db: Db,
  tenantId: string,
  assetQuery: string,
): Promise<WealthfolioTaxonomyAssignments> {
  if (typeof assetQuery !== 'string' || assetQuery.trim() === '' || assetQuery.length > 200) {
    throw refused('assetQuery is not usable')
  }
  return parse(
    toolLabel('get_asset_taxonomy_assignments'),
    taxonomyAssignmentsResultSchema,
    await callTool(db, tenantId, 'get_asset_taxonomy_assignments', { assetQuery }),
  )
}

/** Cash per account and currency. `accountId` null means every account. */
export async function fetchCashBalancesRaw(
  db: Db,
  tenantId: string,
  accountId: string | null = null,
): Promise<WealthfolioCashBalances> {
  const args: Record<string, unknown> = {}
  if (accountId !== null) args['accountId'] = idArg(accountId, 'accountId')
  return parse(
    toolLabel('get_cash_balances'),
    cashBalancesResultSchema,
    await callTool(db, tenantId, 'get_cash_balances', args),
  )
}

/**
 * Daily value history for `startDate` to `endDate`, both inclusive, as YYYY-MM-DD.
 *
 * Wealthfolio returns at most 400 points and silently keeps the earliest 400, so a longer
 * window is **refused here** and the caller windows the request. `accountId` null means
 * every account. A window before the first activity is `valuations: []`, not zeros.
 */
export async function fetchValuationHistoryRaw(
  db: Db,
  tenantId: string,
  accountId: string | null,
  startDate: string,
  endDate: string,
): Promise<WealthfolioValuationHistory> {
  const first = dayNumber(startDate, 'startDate')
  const last = dayNumber(endDate, 'endDate')
  if (last < first) throw refused('endDate is before startDate')
  if (last - first + 1 > HISTORY_MAX_DAYS) {
    throw refused(`the window is longer than ${HISTORY_MAX_DAYS} days; request it in windows`)
  }
  const args: Record<string, unknown> = { startDate, endDate }
  if (accountId !== null) args['accountId'] = idArg(accountId, 'accountId')
  return parse(
    toolLabel('get_valuation_history'),
    valuationHistoryResultSchema,
    await callTool(db, tenantId, 'get_valuation_history', args),
  )
}

/** True when Wealthfolio says it returned fewer points than the window holds. */
export function isHistoryTruncated(history: WealthfolioValuationHistory): boolean {
  return (
    history.truncated === true ||
    (history.originalCount != null && history.originalCount > history.valuations.length)
  )
}

/** Performance over one of the tool's fixed periods. `accountId` null means every account. */
export async function fetchPerformanceRaw(
  db: Db,
  tenantId: string,
  accountId: string | null,
  period: PerformancePeriod,
): Promise<WealthfolioPerformance> {
  if (!PERFORMANCE_PERIODS.includes(period)) throw refused('period is not one the tool accepts')
  const args: Record<string, unknown> = { period }
  if (accountId !== null) args['accountId'] = idArg(accountId, 'accountId')
  return parse(
    toolLabel('get_performance'),
    performanceResultSchema,
    await callTool(db, tenantId, 'get_performance', args),
  )
}
