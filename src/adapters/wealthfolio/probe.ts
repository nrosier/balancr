/**
 * Capability check for Wealthfolio (#657).
 *
 * Reports on the reads Balancr depends on, once, and says which one broke. Two failure
 * modes are kept apart, as in `../ghostfolio/probe.ts`:
 *
 *  - `unreachable`: Wealthfolio did not answer, or refused the token. Transient.
 *  - `shape-mismatch`: it answered, but not with something Balancr will trust. Every
 *    safety refusal lives here too, so a job that treats `shape-mismatch` as "write no
 *    snapshot" is safe by default.
 *
 * **Fails closed on write capability.** `tools/list` has to include all eight allowlisted
 * tools, and EVERY tool the server lists for this token must carry `readOnlyHint: true`.
 * A single tool without it means the token can write, and the probe says so and refuses.
 * That is a statement about the token's scopes, which is the one thing Balancr cannot
 * enforce from here: the allowlist keeps Balancr from calling a writer, the probe keeps
 * the owner from leaving a writing token in place.
 *
 * Also checked, each as its own failure with a specific message: the base currency has to
 * equal `config.BASE_CURRENCY` (every cents figure would otherwise be in the wrong
 * currency), and null money in a cash or holdings sample is a loud failure, not a zero.
 *
 * Nothing here logs an amount, a token or a URL. A probe report is a shape report.
 */
import { config } from '../../config.ts'
import type { Db } from '../../db/index.ts'
import { logger } from '../../logger.ts'
import { ALLOWED_TOOLS } from './allowlist.ts'
import {
  HOLDINGS_CAP,
  fetchAccountsRaw,
  fetchCashBalancesRaw,
  fetchHealth,
  fetchHoldingsRaw,
  listTools,
  resetWealthfolioSession,
} from './client.ts'
import { WealthfolioError } from './types.ts'
import {
  PortfolioError,
  type ProbeCheck,
  type ProbeReport,
  type ProbeStatus,
} from '../portfolio/types.ts'

const log = logger.child({ module: 'wealthfolio:probe' })

const HEALTH = '/api/v1/healthz'
const TOOLS = '/mcp tools/list'
const ACCOUNTS = '/mcp tools/call get_accounts'
const CASH = '/mcp tools/call get_cash_balances'
const HOLDINGS = '/mcp tools/call get_holdings'

/** A check that ran, understood the answer, and does not accept it. */
class Refusal extends Error {}

/**
 * Unreachable means "no usable answer": no HTTP exchange, a rejected token, a server
 * error, a missing configuration. Everything else is a shape problem. The kind carried
 * by `WealthfolioError` decides, not the presence of a status (unlike Ghostfolio's probe),
 * because a JSON-RPC error and a tool error arrive on a 200. A `tooLarge` reply is a
 * shape problem on purpose: the server answered, with something Balancr will not read.
 */
function classify(error: unknown): { status: ProbeStatus; message: string } {
  if (error instanceof Refusal) return { status: 'shape-mismatch', message: error.message }
  if (error instanceof WealthfolioError) {
    const unreachable =
      error.kind === 'network' ||
      error.kind === 'auth' ||
      error.kind === 'config' ||
      error.kind === 'redirect' ||
      (error.kind === 'http' && (error.status === undefined || error.status >= 400))
    return { status: unreachable ? 'unreachable' : 'shape-mismatch', message: error.message }
  }
  if (error instanceof PortfolioError) return { status: 'shape-mismatch', message: error.message }
  // Not one of ours: say that a failure happened, never what it carried.
  return { status: 'unreachable', message: 'unexpected failure while probing Wealthfolio' }
}

async function check(path: string, run: () => Promise<string>): Promise<ProbeCheck> {
  try {
    return { path, status: 'ok', detail: await run() }
  } catch (error) {
    const { status, message } = classify(error)
    return { path, status, detail: 'failed', error: message }
  }
}

/** Whether the server's tool list leaves any tool without `readOnlyHint: true`. */
export function writableTools(
  tools: readonly { name: string; annotations?: { readOnlyHint?: boolean | undefined } | null | undefined }[],
): string[] {
  return tools.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name)
}

/** Names in a message are capped: a hostile server must not fill the status panel. */
function names(list: readonly string[], max = 8): string {
  const shown = list.slice(0, max).map((n) => n.slice(0, 60))
  return list.length > max ? `${shown.join(', ')} and ${list.length - max} more` : shown.join(', ')
}

/**
 * Runs every read Balancr depends on, once. Never throws.
 */
export async function probeWealthfolio(db: Db, tenantId: string): Promise<ProbeReport> {
  // A fresh protocol decision, so a server that changed dialect is noticed now and not
  // during the first real job.
  resetWealthfolioSession(tenantId)

  const warnings: string[] = []
  const checks: ProbeCheck[] = []

  checks.push(
    await check(HEALTH, async () => {
      await fetchHealth(db, tenantId)
      return 'reachable'
    }),
  )

  if (checks[0]?.status === 'ok') {
    const toolsCheck = await check(TOOLS, async () => {
      const list = await listTools(db, tenantId)
      if (list.nextCursor != null) {
        // A page we did not read could hold a writing tool. Refuse rather than assume.
        throw new Refusal(
          'tools/list is paged and only the first page was read; ' +
            'cannot confirm that every tool is read-only',
        )
      }
      const writable = writableTools(list.tools)
      if (writable.length > 0) {
        throw new Refusal(
          `the access token can use ${writable.length} tool(s) that are not marked read-only ` +
            `(${names(writable)}). Create a read-only token and save it in Balancr; ` +
            'Balancr will not read from Wealthfolio with a token that can write.',
        )
      }
      const listed = new Set(list.tools.map((tool) => tool.name))
      const missing = ALLOWED_TOOLS.filter((tool) => !listed.has(tool))
      if (missing.length > 0) {
        throw new Refusal(
          `the access token cannot use ${missing.length} tool(s) Balancr needs ` +
            `(${missing.join(', ')}). Grant the read scopes for accounts, holdings, ` +
            'performance and classification.',
        )
      }
      return `${list.tools.length} tools, all read-only, all ${ALLOWED_TOOLS.length} required tools present`
    })
    checks.push(toolsCheck)

    // Everything below calls a tool. If the token is not provably read-only, none of it
    // runs: refusing to read is the point of failing closed.
    if (toolsCheck.status === 'ok') {
      let accountIds: string[] = []

      checks.push(
        await check(ACCOUNTS, async () => {
          const { accounts } = await fetchAccountsRaw(db, tenantId)
          if (accounts.length === 0) warnings.push('get_accounts returned no accounts')
          accountIds = accounts.map((a) => a.id)
          const currencies = new Set(accounts.map((a) => a.currency))
          return `${accounts.length} accounts, ${currencies.size} currencies`
        }),
      )

      checks.push(
        await check(CASH, async () => {
          const cash = await fetchCashBalancesRaw(db, tenantId)
          const base = cash.baseCurrency.toUpperCase()
          if (base !== config.BASE_CURRENCY.toUpperCase()) {
            throw new Refusal(
              `Wealthfolio's base currency is ${base} but Balancr is set to ` +
                `${config.BASE_CURRENCY}. Every amount would be in the wrong currency. ` +
                'Change the base currency in one of them so they match.',
            )
          }
          const nullTotals = cash.accounts.filter((a) => a.totalBaseCurrency == null).length
          if (cash.grandTotalBase == null || nullTotals > 0) {
            throw new Refusal(
              `${nullTotals} cash account(s) have no total in the base currency ` +
                '(usually a currency without an exchange rate in Wealthfolio). ' +
                'Cash would be understated, so Balancr will not read it. ' +
                'Add the missing exchange rate in Wealthfolio.',
            )
          }
          return `${cash.accounts.length} accounts with cash, base currency ${base}`
        }),
      )

      checks.push(
        await check(HOLDINGS, async () => {
          const holdings = await fetchHoldingsRaw(db, tenantId, null)
          const unpriced = holdings.holdings.filter(
            (h) => h.marketValueBase == null || h.price == null,
          ).length
          if (unpriced > 0 || (holdings.holdings.length > 0 && holdings.totalValue == null)) {
            throw new Refusal(
              `${unpriced} holding(s) have no price or value in Wealthfolio. ` +
                'Balancr will not count an unpriced holding as zero. ' +
                'Fix the quote in Wealthfolio (the asset page shows why it is missing).',
            )
          }
          if (holdings.currency != null && holdings.currency.toUpperCase() !== config.BASE_CURRENCY.toUpperCase()) {
            throw new Refusal(
              `holdings are reported in ${holdings.currency.toUpperCase()}, ` +
                `not Balancr's ${config.BASE_CURRENCY}`,
            )
          }
          if (holdings.holdings.length >= HOLDINGS_CAP) {
            warnings.push(
              `get_holdings returned ${HOLDINGS_CAP} rows for all accounts, which is its cap; ` +
                `Balancr reads holdings per account (${accountIds.length} accounts)`,
            )
          }
          return `${holdings.holdings.length} holdings sampled across all accounts, all priced`
        }),
      )
    }
  }

  const status: ProbeStatus = checks.some((c) => c.status === 'shape-mismatch')
    ? 'shape-mismatch'
    : checks.some((c) => c.status === 'unreachable')
      ? 'unreachable'
      : 'ok'

  const report: ProbeReport = { status, checks, warnings, at: new Date() }
  logProbe(report)
  return report
}

function logProbe(report: ProbeReport): void {
  for (const c of report.checks) {
    if (c.status === 'ok') log.debug({ path: c.path, detail: c.detail }, 'probe ok')
    else log.error({ path: c.path, status: c.status, err: c.error }, 'probe failed')
  }
  for (const warning of report.warnings) log.warn({ warning }, 'probe warning')

  if (report.status === 'shape-mismatch') {
    log.error('Wealthfolio responded in a way Balancr will not trust. Portfolio data is disabled until it is fixed.')
  } else if (report.status === 'unreachable') {
    log.warn('Wealthfolio is unreachable; portfolio data will be stale until it returns.')
  }
}

/** A failed report as one message, or null for a healthy one. Same wording as Ghostfolio's. */
export function describeWealthfolioProbeFailure(report: ProbeReport): string | null {
  if (report.status === 'ok') return null
  const failed = report.checks
    .filter((c) => c.status !== 'ok')
    .map((c) => `  ${c.path} [${c.status}]: ${c.error ?? 'unknown'}`)
    .join('\n')
  return `Wealthfolio probe failed (${report.status}):\n${failed}`
}
