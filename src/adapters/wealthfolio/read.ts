/**
 * The Wealthfolio readers (#657, PR-4C): the calls that feed the pure mappers in `map.ts`.
 *
 * Three functions, with the signatures of the Ghostfolio provider members, each returning
 * the normalised type from `../portfolio/types.ts`. Nothing imports this file yet: it is not
 * wired into `portfolioProvider()`, the jobs, the settings or the UI.
 *
 * ## Call plan, per run
 *
 * Every run starts from nothing. The caches below live inside one call and are dropped with
 * it; there is no module-level or cross-run cache, so a second run calls Wealthfolio again.
 * All calls are sequential.
 *
 *  - Accounts: one `get_accounts` call with `includeArchived` and `includeHidden`, so an
 *    archived account is visible to the exclusion check. Included means active and not
 *    archived, the same rule as `map.ts`. Excluded accounts are never read any further.
 *  - Holdings: one `get_holdings` call per INCLUDED account, with that account's id. The
 *    all-accounts answer is never used. Two refusals happen at once, before any per-asset
 *    call: an answer whose `accountScope` is not the account asked for, and an answer with
 *    100 or more rows (`isHoldingsCapped`), because the tool cuts the list at 100 and the
 *    missing rows cannot be told from a real end.
 *  - Assets and classes (details and accounts only): for each distinct asset id across the
 *    included holdings, one `get_asset` and one `get_asset_taxonomy_assignments` call.
 *  - Cash (details and accounts only): one unfiltered `get_cash_balances` call.
 *  - History (performance only): per included account, windows walked backwards from today.
 *    Window `i` ends at today minus `i * 400` days and starts 399 days before its own end, so
 *    each holds 400 days, the windows join up exactly and none overlaps. The walk stops after
 *    the first EMPTY window (Wealthfolio returns `[]` before the first activity) and keeps
 *    that window as evidence. A window that would start before 1970-01-01 is an error, never
 *    a silent stop. Each account's windows go to `stitchHistory` with that account's own
 *    holdings answer, which is what the D4 gate reads.
 *  - Performance: one `get_performance` call, `ALL`, for the one account or for all accounts.
 *
 * ## First activity for `max`
 *
 * The earliest date in the account's windows, and across included accounts for the portfolio.
 * It is taken from the valuation points actually read and never invented: with no history the
 * mapper refuses `max`.
 *
 * ## Ranges
 *
 * `undefined` and `max` read the full history (`ALL`). Every other range is refused before
 * any tool call, with the same `refused` kind the mapper uses.
 *
 * ## Warnings
 *
 * Each internal function returns `{ value, warnings }`. Each exported function logs the
 * warnings ONCE, at warn, as a count and the sentences. The sentences come from the mappers
 * and are fixed: tool names, indices and raw class ids, never an account name, an id or an
 * amount. They are logged here and not returned because the provider shapes have no place
 * for them.
 */
import { config } from '../../config.ts'
import type { Db } from '../../db/index.ts'
import { logger } from '../../logger.ts'
import { dateIn } from '../../util/month.ts'
import type {
  PortfolioAccounts,
  PortfolioDetails,
  PortfolioPerformance,
} from '../portfolio/types.ts'
import { shapeError } from './classes.ts'
import {
  HISTORY_MAX_DAYS,
  HOLDINGS_CAP,
  fetchAccountsRaw,
  fetchAssetRaw,
  fetchCashBalancesRaw,
  fetchHoldingsRaw,
  fetchPerformanceRaw,
  fetchTaxonomyAssignmentsRaw,
  fetchValuationHistoryRaw,
  isHoldingsCapped,
} from './client.ts'
import {
  mapAccounts,
  mapPerformance,
  mapPortfolioDetails,
  stitchHistory,
  type HistoryForAccount,
  type PortfolioInput,
} from './map.ts'
import {
  WealthfolioError,
  type WealthfolioAccounts,
  type WealthfolioAsset,
  type WealthfolioHoldings,
  type WealthfolioTaxonomyAssignments,
  type WealthfolioValuationHistory,
} from './types.ts'

const log = logger.child({ module: 'wealthfolio:read' })

const DAY_MS = 86_400_000

/** The window stride. `HISTORY_MAX_DAYS` is the tool's cap, so a window is exactly one full request. */
const WINDOW_DAYS = HISTORY_MAX_DAYS

/** No window may start before this. Wealthfolio has no data older than any real portfolio. */
const EARLIEST_START = '1970-01-01'

/** At most this many warning sentences go into one log line; `count` says how many there were. */
const MAX_LOGGED_WARNINGS = 20

interface Read<T> {
  readonly value: T
  readonly warnings: string[]
}

// ---------------------------------------------------------------------------
//  Small helpers
// ---------------------------------------------------------------------------

function logWarnings(operation: string, warnings: readonly string[]): void {
  if (warnings.length === 0) return
  log.warn(
    { operation, count: warnings.length, warnings: warnings.slice(0, MAX_LOGGED_WARNINGS) },
    'Wealthfolio mapping produced warnings',
  )
}

function refusedRange(): WealthfolioError {
  // Fixed text: the range is not echoed.
  return new WealthfolioError(
    'refused: only the full history (range max, or no range) is read from Wealthfolio',
    '/mcp',
    'refused',
  )
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/** The base currency, as the mappers compare it. The probe checks the same value. */
function baseCurrency(): string {
  return config.BASE_CURRENCY.toUpperCase()
}

interface IncludedAccount {
  readonly id: string
  readonly trackingMode: string | null
}

/**
 * Active and not archived, which is `includedAccounts` in `map.ts` (not exported there). A
 * missing flag counts as included. A repeated id is listed once here and refused by the mapper.
 */
function includedOf(accounts: WealthfolioAccounts): IncludedAccount[] {
  const seen = new Set<string>()
  const included: IncludedAccount[] = []
  for (const account of accounts.accounts) {
    if (seen.has(account.id)) continue
    seen.add(account.id)
    if (account.isActive === false || account.isArchived === true) continue
    included.push({ id: account.id, trackingMode: account.trackingMode ?? null })
  }
  return included
}

async function readAccounts(db: Db, tenantId: string): Promise<WealthfolioAccounts> {
  // Archived and hidden accounts are asked for so the exclusion check can see them.
  return fetchAccountsRaw(db, tenantId, { includeArchived: true, includeHidden: true })
}

/**
 * One `get_holdings` call for one account, refused here when it cannot be trusted. Both
 * refusals are `shape` errors with fixed text (no id), and both happen before any per-asset call.
 */
async function readAccountHoldings(
  db: Db,
  tenantId: string,
  accountId: string,
): Promise<WealthfolioHoldings> {
  const answer = await fetchHoldingsRaw(db, tenantId, accountId)
  if (answer.accountScope !== accountId) {
    throw shapeError('get_holdings answered for a different account than the one asked for')
  }
  if (isHoldingsCapped(answer)) {
    throw shapeError(
      `get_holdings returned ${HOLDINGS_CAP} or more rows for one account, so the list may be incomplete; nothing is read from it`,
    )
  }
  return answer
}

async function readHoldingsPerAccount(
  db: Db,
  tenantId: string,
  included: readonly IncludedAccount[],
): Promise<Map<string, WealthfolioHoldings>> {
  const holdings = new Map<string, WealthfolioHoldings>()
  for (const account of included) {
    if (holdings.has(account.id)) continue
    holdings.set(account.id, await readAccountHoldings(db, tenantId, account.id))
  }
  return holdings
}

// ---------------------------------------------------------------------------
//  Details and accounts: holdings, assets, classes, cash
// ---------------------------------------------------------------------------

async function gatherPortfolio(db: Db, tenantId: string): Promise<PortfolioInput> {
  const accounts = await readAccounts(db, tenantId)
  const included = includedOf(accounts)
  const holdings = await readHoldingsPerAccount(db, tenantId, included)

  // Per-run caches: these two maps are the whole cache, and they die with this call.
  const assets = new Map<string, WealthfolioAsset>()
  const assignments = new Map<string, WealthfolioTaxonomyAssignments>()
  for (const answer of holdings.values()) {
    for (const row of answer.holdings) {
      const assetId = row.assetId?.trim()
      // A row with no asset id is the mapper's to refuse, naming the row.
      if (assetId === undefined || assetId === '' || assets.has(assetId)) continue
      assets.set(assetId, await fetchAssetRaw(db, tenantId, assetId))
      assignments.set(assetId, await fetchTaxonomyAssignmentsRaw(db, tenantId, assetId))
    }
  }

  const cash = await fetchCashBalancesRaw(db, tenantId)
  return { baseCurrency: baseCurrency(), accounts, cash, holdings, assignments, assets }
}

async function readPortfolioDetails(db: Db, tenantId: string): Promise<Read<PortfolioDetails>> {
  const { details, warnings } = mapPortfolioDetails(await gatherPortfolio(db, tenantId))
  return { value: details, warnings }
}

async function readAccountList(db: Db, tenantId: string): Promise<Read<PortfolioAccounts>> {
  const { accounts, warnings } = mapAccounts(await gatherPortfolio(db, tenantId))
  return { value: accounts, warnings }
}

// ---------------------------------------------------------------------------
//  Performance: history windows, first activity, TWR
// ---------------------------------------------------------------------------

/**
 * One account's windows, newest first, from `today` back to the first empty window.
 * Sequential: each window is requested only after the one before it came back non-empty.
 */
async function readWindows(
  db: Db,
  tenantId: string,
  accountId: string,
  today: string,
): Promise<WealthfolioValuationHistory[]> {
  const windows: WealthfolioValuationHistory[] = []
  for (let i = 0; ; i++) {
    const end = addDays(today, -i * WINDOW_DAYS)
    const start = addDays(end, -(WINDOW_DAYS - 1))
    if (start < EARLIEST_START) {
      // Not a stop: a walk this deep means the "empty window" signal never came.
      throw shapeError(
        'get_valuation_history never returned an empty window before 1970-01-01; the history cannot be read in full',
      )
    }
    const window = await fetchValuationHistoryRaw(db, tenantId, accountId, start, end)
    windows.push(window)
    if (window.valuations.length === 0) return windows
  }
}

/** The earliest valuation date in these windows, or undefined when there is none. */
function earliestDate(windows: readonly WealthfolioValuationHistory[]): string | undefined {
  let first: string | undefined
  for (const window of windows) {
    for (const point of window.valuations) {
      if (first === undefined || point.date < first) first = point.date
    }
  }
  return first
}

async function readPerformance(
  db: Db,
  tenantId: string,
  accountId: string | undefined,
): Promise<Read<PortfolioPerformance>> {
  const accounts = await readAccounts(db, tenantId)
  const included = includedOf(accounts)

  let scope = included
  let accountsForMapper = accounts
  if (accountId !== undefined) {
    const own = included.find((account) => account.id === accountId)
    if (own === undefined) {
      // Excluded or unknown: the same answer, and the id is not echoed.
      throw shapeError('the account asked for is not an included Wealthfolio account')
    }
    scope = [own]
    // The mapper omits TWR whenever the list it is given has an excluded account. For one
    // account's own return that is the wrong question, so it is given that account alone.
    accountsForMapper = { ...accounts, accounts: accounts.accounts.filter((a) => a.id === accountId) }
  }

  // Every holdings answer first, so a capped or mis-scoped account fails before any history
  // call. Each answer travels with its own account's windows (D4).
  const holdingsByAccount = await readHoldingsPerAccount(db, tenantId, scope)

  const today = dateIn(new Date(), config.TZ)
  const histories: HistoryForAccount[] = []
  let firstActivityDate: string | undefined
  for (const account of scope) {
    const holdings = holdingsByAccount.get(account.id)
    if (holdings === undefined) throw shapeError('get_holdings was not read for an included account')
    const windows = await readWindows(db, tenantId, account.id, today)
    histories.push({ accountId: account.id, trackingMode: account.trackingMode, holdings, windows })
    const first = earliestDate(windows)
    if (first !== undefined && (firstActivityDate === undefined || first < firstActivityDate)) {
      firstActivityDate = first
    }
  }

  const stitched = stitchHistory({ baseCurrency: baseCurrency(), accounts: histories })
  const raw = await fetchPerformanceRaw(db, tenantId, accountId ?? null, 'ALL')
  const mapped = mapPerformance({
    baseCurrency: baseCurrency(),
    range: 'max',
    performance: raw,
    accounts: accountsForMapper,
    firstActivityDate,
  })

  const value: PortfolioPerformance = {
    chart: stitched.chart,
    ...(mapped.performance === undefined ? {} : { performance: mapped.performance }),
  }
  return { value, warnings: [...stitched.warnings, ...mapped.warnings] }
}

// ---------------------------------------------------------------------------
//  Exports: the signatures of the Ghostfolio provider members
// ---------------------------------------------------------------------------

export async function fetchPortfolioDetails(db: Db, tenantId: string): Promise<PortfolioDetails> {
  const { value, warnings } = await readPortfolioDetails(db, tenantId)
  logWarnings('details', warnings)
  return value
}

export async function fetchPortfolioPerformance(
  db: Db,
  tenantId: string,
  range?: string,
  accountId?: string,
): Promise<PortfolioPerformance> {
  // Before any tool call. `undefined` and `max` are the full history; nothing else is mapped.
  if (range !== undefined && range !== 'max') throw refusedRange()
  const { value, warnings } = await readPerformance(db, tenantId, accountId)
  logWarnings('performance', warnings)
  return value
}

export async function fetchAccounts(db: Db, tenantId: string): Promise<PortfolioAccounts> {
  const { value, warnings } = await readAccountList(db, tenantId)
  logWarnings('accounts', warnings)
  return value
}
