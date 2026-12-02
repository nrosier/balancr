/**
 * Wealthfolio's MCP answers, turned into Balancr's normalised portfolio shapes (#657).
 *
 * Pure: no network, no `fetch`, no I/O, and no import of `client.ts`. The caller (PR-4C)
 * reads the tools and passes the answers in; nothing here reaches Wealthfolio.
 *
 * ## Money
 *
 * Every figure is summed as integer cents and emitted as `centsToAmount(cents)`, which is
 * the only place cents become a float. A `null` money field is a `shape` error that names
 * the tool and the field. It is never read as zero and never shrinks a total. `-0` is
 * normalised to `0`.
 *
 * ## Decisions in force (issue #657, 2026-12-01)
 *
 *  - D1: a holding split across asset classes becomes one row per class. The dominant part
 *    keeps the ISIN, name, quantity and price. Every other part gets the symbol
 *    `<symbol>#<CLASS>`, no ISIN, quantity 0 and the full unit price. The parts sum exactly
 *    to the holding's value.
 *  - D2: one `CASH:<accountId>` LIQUIDITY row per included account with non-zero cash.
 *  - D3: an unmapped class gives `assetClass: null` and a warning. The rest still works.
 *  - D4: no history series is built while any included holding is unpriced.
 *  - D5: portfolio-wide history is the sum of the included accounts' series. TWR is omitted,
 *    with a warning, when any account is excluded.
 *
 * Warnings never carry amounts, URLs, tokens or account names. They name a tool and an
 * index, or a fixed sentence.
 */
import {
  type PortfolioAccounts,
  type PortfolioDetails,
  type PortfolioHolding,
} from '../portfolio/types.ts'
import {
  apportionCents,
  centsToAmount,
  classifyAssignments,
  shapeError,
  toCentsStrict,
  type ClassPart,
} from './classes.ts'
import {
  WealthfolioError,
  type PerformancePeriod,
  type WealthfolioAccounts,
  type WealthfolioAsset,
  type WealthfolioCashBalances,
  type WealthfolioHoldings,
  type WealthfolioPerformance,
  type WealthfolioTaxonomyAssignments,
  type WealthfolioValuationHistory,
} from './types.ts'

/**
 * `get_holdings` returns at most 100 rows. This mirrors `HOLDINGS_CAP` in `client.ts`, which
 * this file may not import. The 99-row and 100-row cases in `test/unit/wealthfolio-map.test.ts`
 * fail if the two ever drift apart.
 */
const HOLDINGS_ROW_CAP = 100

const DAY_MS = 86_400_000
const DATE = /^\d{4}-\d{2}-\d{2}$/
const CURRENCY = /^[A-Za-z]{3}$/

// ---------------------------------------------------------------------------
//  Errors and money helpers
// ---------------------------------------------------------------------------

/** Shared with `classes.ts` (`shapeError`), so both files build the same error. */
const shape = shapeError

/** Integer cents of a required money field. Null or absent throws, naming the field. */
function requiredCents(path: string, value: number | null | undefined): number {
  if (value === null || value === undefined) {
    throw shape(`${path} is null; Wealthfolio reported no figure, so nothing is totalled from it`)
  }
  return guardRange(path, () => toCentsStrict(value))
}

/**
 * `classes.ts` throws a plain `RangeError` when an amount is outside its exact range. That is
 * not a `WealthfolioError`, and `probe.ts` would read it as an unreachable server. Rethrown here
 * as a `shape` error that names the path and never the value.
 */
function guardRange<T>(path: string, compute: () => T): T {
  try {
    return compute()
  } catch (error) {
    if (error instanceof RangeError) {
      throw shape(`${path} is out of the range Balancr can total exactly; nothing is totalled from it`)
    }
    throw error
  }
}

/** A base-currency check. A present, different code throws; an absent one throws if required. */
function checkCurrency(
  path: string,
  reported: string | null | undefined,
  base: string,
  required: boolean,
): void {
  if (reported === null || reported === undefined) {
    if (required) throw shape(`${path} is missing, so the base currency cannot be confirmed`)
    return
  }
  if (reported !== base) throw shape(`${path} does not match the configured base currency`)
}

function assertBaseCurrency(base: string): void {
  if (!CURRENCY.test(base)) {
    throw new WealthfolioError('the configured base currency is not a currency code', '/mcp', 'config')
  }
}

function nonEmpty(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * The ISIN an asset reports, or undefined. Trimmed and uppercased. Not validated: the
 * format is the data source's to get right, and a fixture ISIN is 13 characters. An empty
 * or missing ISIN is undefined, and the caller falls back to the symbol.
 */
function isinFromAsset(asset: { isin?: string | null | undefined } | null | undefined): string | undefined {
  const isin = nonEmpty(asset?.isin)
  return isin === undefined ? undefined : isin.toUpperCase()
}

// ---------------------------------------------------------------------------
//  Accounts
// ---------------------------------------------------------------------------

interface IncludedAccount {
  readonly id: string
  readonly name: string
  readonly currency: string
  readonly accountType: string | null
  readonly trackingMode: string | null
  /** Index in the `get_accounts` answer, for warnings. */
  readonly index: number
}

/**
 * The accounts that count: everything `get_accounts` returns except `isActive === false` and
 * `isArchived === true`. A missing flag counts as included. A duplicate id throws.
 */
function includedAccounts(accounts: WealthfolioAccounts): {
  included: IncludedAccount[]
  excludedCount: number
} {
  const seen = new Set<string>()
  const included: IncludedAccount[] = []
  let excludedCount = 0
  accounts.accounts.forEach((account, index) => {
    if (seen.has(account.id)) throw shape(`get_accounts.accounts[${index}].id is listed twice`)
    seen.add(account.id)
    if (account.isActive === false || account.isArchived === true) {
      excludedCount += 1
      return
    }
    included.push({
      id: account.id,
      name: account.name,
      currency: account.currency,
      accountType: account.accountType ?? null,
      trackingMode: account.trackingMode ?? null,
      index,
    })
  })
  return { included, excludedCount }
}

// ---------------------------------------------------------------------------
//  Shared input
// ---------------------------------------------------------------------------

export interface PortfolioInput {
  /** The base currency Balancr reports in. Every answer must be in it. */
  readonly baseCurrency: string
  readonly accounts: WealthfolioAccounts
  readonly cash: WealthfolioCashBalances
  /**
   * One `get_holdings` answer per included account, keyed by account id. Each answer must be
   * fetched with accountId equal to its key; never use the all-accounts answer; an answer whose
   * accountScope differs is refused. The 100-row cap applies per account.
   */
  readonly holdings: ReadonlyMap<string, WealthfolioHoldings>
  /** One `get_asset_taxonomy_assignments` answer per asset, keyed by asset id. */
  readonly assignments: ReadonlyMap<string, WealthfolioTaxonomyAssignments>
  /** One `get_asset` answer per asset, keyed by asset id. Supplies the ISIN. */
  readonly assets: ReadonlyMap<string, WealthfolioAsset>
}

interface Context {
  readonly assignments: ReadonlyMap<string, WealthfolioTaxonomyAssignments>
  readonly assets: ReadonlyMap<string, WealthfolioAsset>
}

/** Money and currency of one included account's holdings. */
interface AccountHoldings {
  readonly accountId: string
  readonly valueCents: number
  readonly rows: PortfolioHolding[]
  /** The asset id each row in `rows` came from, index for index. Used only for key collisions. */
  readonly owners: string[]
  readonly warnings: string[]
}

interface CashEntry {
  readonly accountId: string
  readonly accountCents: number
  readonly baseCents: number
  readonly warnings: string[]
}

interface Built {
  readonly included: IncludedAccount[]
  readonly accountHoldings: AccountHoldings[]
  readonly cashEntries: Map<string, CashEntry>
  readonly warnings: string[]
}

// ---------------------------------------------------------------------------
//  Holdings
// ---------------------------------------------------------------------------

function localCurrencyOf(path: string, value: string | null | undefined): string {
  if (value === null || value === undefined || !CURRENCY.test(value)) {
    throw shape(`${path}.localCurrency is missing or not a currency code`)
  }
  return value.toUpperCase()
}

/**
 * Index of the dominant part: the largest weight. Ties go to the lower categoryId, and the
 * unclassified remainder (no categoryId) loses every tie. Deterministic for a given input.
 */
function dominantIndex(parts: readonly ClassPart[]): number {
  let best = 0
  for (let k = 1; k < parts.length; k++) {
    const candidate = parts[k]!
    const incumbent = parts[best]!
    if (candidate.weightBasisPoints !== incumbent.weightBasisPoints) {
      if (candidate.weightBasisPoints > incumbent.weightBasisPoints) best = k
      continue
    }
    const candidateId = candidate.categoryId
    const incumbentId = incumbent.categoryId
    if (candidateId !== null && (incumbentId === null || candidateId < incumbentId)) best = k
  }
  return best
}

/**
 * The suffix of a split row's symbol. Balancr's class where there is one, otherwise the raw
 * taxonomy category (`ALTERNATIVES`), otherwise `UNCLASSIFIED` for the remainder. Category
 * ids are unique within one asset (`classifyAssignments` refuses duplicates), so the suffixes
 * are distinct as long as no category is itself named `UNCLASSIFIED`; if one were, the key
 * check in `mapRow` throws rather than merging two rows.
 */
function partSuffix(part: ClassPart): string {
  if (part.assetClass !== null) return part.assetClass
  return part.categoryId ?? 'UNCLASSIFIED'
}

/** One `get_holdings` row, as one or more output rows (D1). */
function mapRow(
  index: number,
  row: WealthfolioHoldings['holdings'][number],
  ctx: Context,
): { rows: PortfolioHolding[]; owners: string[]; valueCents: number; warnings: string[] } {
  const path = `get_holdings.holdings[${index}]`
  const assetId = nonEmpty(row.assetId)
  if (assetId === undefined) throw shape(`${path}.assetId is missing`)

  // Money first: a null figure is the most useful thing to say about an unpriced row.
  const valueCents = requiredCents(`${path}.marketValueBase`, row.marketValueBase)
  const priceCents = requiredCents(`${path}.price`, row.price)
  const currency = localCurrencyOf(path, row.localCurrency)

  const asset = ctx.assets.get(assetId)
  if (asset === undefined) throw shape(`${path}: no get_asset answer was supplied for this asset`)
  const taxonomy = ctx.assignments.get(assetId)
  if (taxonomy === undefined) {
    throw shape(`${path}: no get_asset_taxonomy_assignments answer was supplied for this asset`)
  }

  const isin = isinFromAsset(asset.asset)
  const symbolRaw = nonEmpty(row.symbol) ?? nonEmpty(asset.asset.symbol)
  const base = symbolRaw ?? isin
  if (base === undefined) throw shape(`${path}.symbol is missing, and the asset has no ISIN`)

  const parts = classifyAssignments(taxonomy.assignments)
  const warnings: string[] = []
  for (const part of parts) {
    if (part.warning !== null) warnings.push(`${path}: ${part.warning}`)
  }

  const shares = guardRange(path, () =>
    apportionCents(
      valueCents,
      parts.map((part, k) => ({ key: String(k), weightBasisPoints: part.weightBasisPoints })),
    ),
  )
  const dominant = dominantIndex(parts)
  const name = row.name ?? null
  // The unit price is rounded to whole cents here, because the snapshot stores whole cents. A
  // price below half a cent therefore emits 0. A stored 0 is read downstream as "unpriced":
  // snapshot.ts substitutes another row's price when it sees 0 (about line 114), so a real
  // holding priced below one cent is mis-reported as unpriced. The holding VALUE is not affected:
  // it comes from marketValueBase, not from price times quantity. Known limitation, not fixed here:
  // the fix belongs in the snapshot store, which has no dedicated issue yet, so it is tracked
  // under the umbrella issue #657 until one is opened.
  const marketPrice = centsToAmount(priceCents)

  const rows: PortfolioHolding[] = parts.map((part, k) => {
    const share = shares[k]
    if (share === undefined) throw shape(`${path}: class split did not return every part`)
    const isDominant = k === dominant
    const output: PortfolioHolding = {
      symbol: isDominant ? (symbolRaw ?? null) : `${base}#${partSuffix(part)}`,
      name: isDominant ? name : null,
      currency,
      quantity: isDominant ? row.quantity : 0,
      marketPrice,
      valueInBaseCurrency: centsToAmount(share.cents),
      assetClass: part.assetClass,
      isin: isDominant ? isin : undefined,
    }
    return output
  })

  const keys = rows.map((output) => output.isin ?? output.symbol ?? '')
  if (new Set(keys).size !== keys.length) {
    throw shape(`${path}: class split produced two rows with the same key`)
  }

  return { rows, owners: rows.map(() => assetId), valueCents, warnings }
}

/** One account's `get_holdings` answer: row by row, then reconciled against its own total. */
function mapAccountHoldings(
  accountId: string,
  answer: WealthfolioHoldings,
  base: string,
  ctx: Context,
): AccountHoldings {
  const label = 'get_holdings'
  checkCurrency(`${label}.currency`, answer.currency, base, true)
  // `truncated` is not the test: it is also set when only cash rows were left out. Ninety-nine
  // rows are whole; a hundredth row means the list may stop short, so it is never trusted.
  if (answer.holdings.length >= HOLDINGS_ROW_CAP) {
    throw shape(
      `${label} returned ${HOLDINGS_ROW_CAP} or more rows, so the list may be incomplete; nothing is totalled from it`,
    )
  }

  // Rows first, so a null figure is named before anything else about the answer. The scope
  // check follows: an answer for "all" accounts must never be counted as one account's.
  const rows: PortfolioHolding[] = []
  const owners: string[] = []
  const warnings: string[] = []
  let valueCents = 0
  answer.holdings.forEach((row, index) => {
    const mapped = mapRow(index, row, ctx)
    rows.push(...mapped.rows)
    owners.push(...mapped.owners)
    warnings.push(...mapped.warnings)
    valueCents += mapped.valueCents
  })
  // Finding 2: a null or absent scope is not evidence. The answer must name this account.
  if (answer.accountScope !== accountId) {
    throw shape(`${label} answered for a different account than the one asked for`)
  }

  // Reconcile against the tool's own total. A row dropped from the list shows here.
  const totalCents = requiredCents(`${label}.totalValue`, answer.totalValue)
  // Each row's value rounds to whole cents, by at most half a cent, and the total rounds by at most
  // half a cent too: the gap is at most n/2 + 1/2 cents, so it is an integer at most ceil(n/2).
  const tolerance = Math.ceil(answer.holdings.length / 2)
  if (!Number.isSafeInteger(valueCents) || Math.abs(valueCents - totalCents) > tolerance) {
    throw shape(`${label} rows do not add up to its totalValue; a row may be missing`)
  }

  return { accountId, valueCents, rows, owners, warnings }
}

/** True when any row of a `get_holdings` answer has no value or no price. */
export function hasUnpricedHoldings(holdings: WealthfolioHoldings): boolean {
  return holdings.holdings.some(
    (row) => row.marketValueBase === null || row.marketValueBase === undefined || row.price === null || row.price === undefined,
  )
}

// ---------------------------------------------------------------------------
//  Cash
// ---------------------------------------------------------------------------

/** Cash for the included accounts only. Every other entry is ignored, and so are its nulls. */
function mapCash(
  cash: WealthfolioCashBalances,
  base: string,
  included: ReadonlySet<string>,
): { entries: Map<string, CashEntry>; warnings: string[] } {
  checkCurrency('get_cash_balances.baseCurrency', cash.baseCurrency, base, true)

  const entries = new Map<string, CashEntry>()
  const warnings: string[] = []
  cash.accounts.forEach((account, index) => {
    if (!included.has(account.accountId)) return
    const path = `get_cash_balances.accounts[${index}]`
    if (entries.has(account.accountId)) throw shape(`${path}.accountId is listed twice`)

    if (account.status !== null && account.status !== undefined && account.status !== 'ready') {
      throw shape(`${path}.status is not ready, so the cash cannot be trusted`)
    }
    const accountCents = requiredCents(`${path}.totalAccountCurrency`, account.totalAccountCurrency)
    const baseCents = requiredCents(`${path}.totalBaseCurrency`, account.totalBaseCurrency)

    const entryWarnings: string[] = []
    const anyNegative =
      baseCents < 0 || account.balances.some((balance) => balance.amount < 0)
    if (anyNegative) {
      // Kept as it is: a negative balance is a real bank position, and hiding it would move
      // the total. The warning says so.
      entryWarnings.push(`${path} has a negative balance; it is kept as a negative figure`)
    }

    entries.set(account.accountId, { accountId: account.accountId, accountCents, baseCents, warnings: entryWarnings })
    warnings.push(...entryWarnings)
  })
  return { entries, warnings }
}

// ---------------------------------------------------------------------------
//  Build, shared by the two account-level mappers
// ---------------------------------------------------------------------------

function build(input: PortfolioInput): Built {
  assertBaseCurrency(input.baseCurrency)
  const base = input.baseCurrency
  const { included } = includedAccounts(input.accounts)
  const includedIds = new Set(included.map((account) => account.id))
  const ctx: Context = { assignments: input.assignments, assets: input.assets }

  const accountHoldings: AccountHoldings[] = included.map((account) => {
    const answer = input.holdings.get(account.id)
    if (answer === undefined) throw shape('get_holdings was not read for an included account')
    return mapAccountHoldings(account.id, answer, base, ctx)
  })

  // `toHoldingSnapshots` keys a position on `isin ?? symbol`, and merges rows with the same key.
  // Three rules keep that merge honest, and the same asset never collides with itself:
  //  - Two distinct assets with NO ISIN that share a bare symbol are refused (item 4 of #657 review).
  //  - An ISIN-less symbol that equals an ISIN already used by another asset is refused.
  //  - Two assets sharing an ISIN are one instrument (a cross-listing, or one fund at two brokers),
  //    and merge on purpose, but only when their classes agree. A different class is refused,
  //    because the merge keeps the first row's class and would move value between classes silently.
  interface KeyUse {
    readonly owner: string
    readonly isIsin: boolean
    readonly assetClass: string | null
    /** `<account>.rows[<n>]`, the output row index, for the message. */
    readonly where: string
  }
  const keys = new Map<string, KeyUse>()
  accountHoldings.forEach((entry, a) => {
    entry.rows.forEach((row, i) => {
      const use: KeyUse = {
        owner: entry.owners[i]!,
        isIsin: row.isin !== undefined,
        assetClass: row.assetClass ?? null,
        where: `accounts[${a}].rows[${i}]`,
      }
      const key = row.isin ?? row.symbol ?? ''
      const seen = keys.get(key)
      if (seen === undefined || seen.owner === use.owner) {
        if (seen === undefined) keys.set(key, use)
        return
      }
      if (seen.isIsin && use.isIsin) {
        // Same ISIN, different assets: one instrument. Merged only when the classes agree.
        if (seen.assetClass !== use.assetClass) {
          throw shape(`get_holdings: ${seen.where} and ${use.where} share an ISIN but differ in asset class`)
        }
        return
      }
      if (!seen.isIsin && !use.isIsin) {
        throw shape('get_holdings: two distinct assets without an ISIN share a symbol')
      }
      // One row's symbol equals another asset's ISIN, in either order.
      throw shape(`get_holdings: ${seen.where} and ${use.where} produce the same instrument key`)
    })
  })

  const cash = mapCash(input.cash, base, includedIds)
  return {
    included,
    accountHoldings,
    cashEntries: cash.entries,
    warnings: [...accountHoldings.flatMap((entry) => entry.warnings), ...cash.warnings],
  }
}

/**
 * The portfolio's holdings and cash, as Balancr's `PortfolioDetails`.
 *
 * Holdings come first in account order, then one cash row per included account with
 * non-zero cash (D2). Every money field is integer cents on the way in and out.
 */
export function mapPortfolioDetails(input: PortfolioInput): { details: PortfolioDetails; warnings: string[] } {
  const built = build(input)
  const holdings: PortfolioHolding[] = built.accountHoldings.flatMap((entry) => entry.rows)

  for (const account of built.included) {
    const entry = built.cashEntries.get(account.id)
    if (entry === undefined || entry.baseCents === 0) continue
    holdings.push({
      symbol: `CASH:${account.id}`,
      name: 'Cash',
      currency: input.baseCurrency,
      quantity: centsToAmount(entry.baseCents),
      marketPrice: 1,
      valueInBaseCurrency: centsToAmount(entry.baseCents),
      assetClass: 'LIQUIDITY',
    })
  }

  return { details: { holdings }, warnings: built.warnings }
}

/**
 * Each included account: its cash balance in its own currency and in the base currency, and
 * its value (cash plus priced positions) in the base currency.
 *
 * An included account with no cash entry has no cash row (D2), so its cash is zero. That is
 * a statement about absence, not a missing figure: a null figure still throws.
 */
export function mapAccounts(input: PortfolioInput): { accounts: PortfolioAccounts; warnings: string[] } {
  const built = build(input)
  const warnings: string[] = []
  const { excludedCount } = includedAccounts(input.accounts)
  if (excludedCount > 0) {
    warnings.push(`${excludedCount} account(s) excluded because they are inactive or archived`)
  }

  // One lookup table, built once: the per-account `find` made this loop quadratic in accounts.
  const holdingsByAccount = new Map(built.accountHoldings.map((entry) => [entry.accountId, entry]))
  const accounts = built.included.map((account) => {
    const holdings = holdingsByAccount.get(account.id)
    if (holdings === undefined) throw shape('get_holdings was not read for an included account')
    const cash = built.cashEntries.get(account.id)
    const accountCents = cash === undefined ? 0 : cash.accountCents
    const baseCents = cash === undefined ? 0 : cash.baseCents

    if (account.accountType === 'CASH' && holdings.rows.length > 0) {
      warnings.push(`get_accounts.accounts[${account.index}] is a CASH account but holds positions`)
    }
    if (account.trackingMode !== 'TRANSACTIONS') {
      warnings.push(`get_accounts.accounts[${account.index}].trackingMode is not TRANSACTIONS`)
    }

    const valueCents = baseCents + holdings.valueCents
    if (!Number.isSafeInteger(valueCents)) throw shape('an account value is out of range')
    return {
      id: account.id,
      name: account.name,
      currency: account.currency,
      balance: centsToAmount(accountCents),
      balanceInBaseCurrency: centsToAmount(baseCents),
      valueInBaseCurrency: centsToAmount(valueCents),
    }
  })

  // Finding A: the holdings and cash warnings (D3 unmapped class, partial classification,
  // negative cash) are part of this answer too, and must reach the caller.
  return { accounts: { accounts }, warnings: [...built.warnings, ...warnings] }
}

// ---------------------------------------------------------------------------
//  Valuation history
// ---------------------------------------------------------------------------

export interface HistoryForAccount {
  /** The account these windows were requested for. Each window's `accountScope` must equal it. */
  readonly accountId: string
  /** The account's `trackingMode` from `get_accounts`. Only `TRANSACTIONS` has a true history. */
  readonly trackingMode: string | null
  /**
   * The `get_holdings` answer for this account, the same one its holdings were built from. The
   * D4 gate reads it here, so no caller can say "priced" for an account whose answer has a null
   * price. Its row count is the position count used for the empty-series warning.
   */
  readonly holdings: WealthfolioHoldings
  /** The windows read for this account, in any order. */
  readonly windows: readonly WealthfolioValuationHistory[]
}

export interface StitchedHistory {
  /** Ascending, one point per date. `value` is in base currency. */
  readonly chart: { date: string; value: number }[]
  readonly warnings: string[]
}

/**
 * Day count since the epoch. Kept here rather than `daysBetween` in `src/util/month.ts`: that
 * helper throws a plain `Error` on a bad date, and every date this file reads must fail as a
 * `shape` error that names the field. This is called only after `isRealCalendarDate`, so the
 * plain arithmetic is safe.
 */
function dayNumber(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / DAY_MS
}

/**
 * True only for a real calendar date. `Date.parse` rolls `2026-02-30` over to 1 March, so the
 * parsed date is read back and must match the input exactly. Leap years follow from that check.
 */
function isRealCalendarDate(date: string): boolean {
  if (!DATE.test(date)) return false
  const parsed = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
}

function isTruncated(window: WealthfolioValuationHistory): boolean {
  return (
    window.truncated === true ||
    (window.originalCount !== null &&
      window.originalCount !== undefined &&
      window.originalCount > window.valuations.length)
  )
}

interface AccountSeries {
  readonly first: string
  readonly last: string
  readonly cents: ReadonlyMap<string, number>
}

/** One account's daily series, validated and deduplicated. Null when it has no points. */
function accountSeries(history: HistoryForAccount, base: string): AccountSeries | null {
  // Item 1. The D4 gate reads this holdings answer, so the answer must be for this account. A
  // priced answer for another account, or one with no scope, must not satisfy the gate.
  if (history.holdings.accountScope !== history.accountId) {
    throw shape('get_holdings answered for a different account than the one asked for, so the D4 gate cannot be read')
  }
  if (hasUnpricedHoldings(history.holdings)) {
    // Wealthfolio counts an unpriced holding as zero here, not as missing, so the series
    // would sit silently low. Refused until the real-instance check says otherwise (D4).
    throw shape('get_valuation_history refused: a holding is unpriced, so the series would be silently low')
  }

  const cents = new Map<string, number>()
  history.windows.forEach((window, w) => {
    const path = `get_valuation_history[${w}]`
    // The scope is required, not optional: an answer for "all" accounts, for another account or
    // with no scope at all must never be counted as this account's series. The message names the
    // tool and field and never the values.
    if (window.accountScope !== history.accountId) {
      throw shape(`get_valuation_history[${w}].accountScope: get_valuation_history answered for a different account than the one asked for`)
    }
    checkCurrency(`${path}.currency`, window.currency, base, true)
    if (isTruncated(window)) {
      throw shape(`${path} is truncated; the window must be requested in smaller parts`)
    }
    window.valuations.forEach((point, i) => {
      if (!DATE.test(point.date)) throw shape(`${path}.valuations[${i}].date is not YYYY-MM-DD`)
      if (!isRealCalendarDate(point.date)) throw shape(`${path}.valuations[${i}].date is not a real calendar date`)
      checkCurrency(`${path}.valuations[${i}].currency`, point.currency, base, true)
      const pointCents = requiredCents(`${path}.valuations[${i}].totalValue`, point.totalValue)
      const seen = cents.get(point.date)
      if (seen === undefined) {
        cents.set(point.date, pointCents)
      } else if (seen !== pointCents) {
        throw shape(`${path}.valuations[${i}] conflicts with another window's value for the same date`)
      }
    })
  })

  const dates = [...cents.keys()].sort()
  if (dates.length === 0) return null
  for (let k = 1; k < dates.length; k++) {
    if (dayNumber(dates[k]!) - dayNumber(dates[k - 1]!) !== 1) {
      throw shape('get_valuation_history has a gap in its daily series; the windows do not join up')
    }
  }
  return { first: dates[0]!, last: dates[dates.length - 1]!, cents }
}

/**
 * The portfolio's value per day, from each account's windows (D5).
 *
 * Each account's windows are sorted and deduplicated (identical duplicates merge, conflicting
 * ones throw). A truncated window, a null total, a currency mismatch or a daily gap throws.
 * Accounts with no points contribute nothing. An account whose series starts later
 * contributes zero before its first date. A series that stops before the others throws,
 * because its missing tail cannot be told from a real zero.
 *
 * Refuses (throws) if any account's holdings include an unpriced holding (D4).
 */
export function stitchHistory(input: {
  readonly baseCurrency: string
  readonly accounts: readonly HistoryForAccount[]
}): StitchedHistory {
  assertBaseCurrency(input.baseCurrency)
  const base = input.baseCurrency
  // Item 2. Two entries for one account would sum its series twice. Refused, not merged.
  const seenIds = new Set<string>()
  input.accounts.forEach((history, index) => {
    if (seenIds.has(history.accountId)) throw shape(`accounts[${index}].accountId is listed twice`)
    seenIds.add(history.accountId)
  })
  const series = input.accounts.map((history) => accountSeries(history, base))
  const present = series.filter((entry): entry is AccountSeries => entry !== null)
  const warnings: string[] = []
  // Finding 9. Absence is valid for a no-activity account, so nothing here throws. But a
  // non-TRANSACTIONS account has no true history, and an account with positions but an empty
  // series must not be counted as zero without a word.
  input.accounts.forEach((history, index) => {
    if (history.trackingMode !== 'TRANSACTIONS') {
      warnings.push(`accounts[${index}].trackingMode is not TRANSACTIONS, so its valuation history is not a transaction history`)
    }
    if (series[index] === null && history.holdings.holdings.length > 0) {
      warnings.push(`accounts[${index}] has positions but no valuation history in this window; it counts as zero`)
    }
  })
  const withoutHistory = series.length - present.length
  if (withoutHistory > 0) {
    warnings.push(`${withoutHistory} account(s) have no valuation history in this window; they count as zero`)
  }
  if (present.length === 0) return { chart: [], warnings }

  const last = present.reduce((max, entry) => (entry.last > max ? entry.last : max), present[0]!.last)
  for (const entry of present) {
    if (entry.last !== last) {
      throw shape('get_valuation_history: one account ends before the others; its window is incomplete')
    }
  }

  const union = [...new Set(present.flatMap((entry) => [...entry.cents.keys()]))].sort()
  const chart = union.map((date) => {
    let sum = 0
    for (const entry of present) {
      const value = entry.cents.get(date)
      if (value !== undefined) {
        sum += value
      } else if (date < entry.first) {
        // Before this account's first activity: nothing held, so nothing to add.
      } else {
        throw shape('get_valuation_history has a gap in its daily series; the windows do not join up')
      }
    }
    if (!Number.isSafeInteger(sum)) throw shape('a portfolio total is out of range')
    return { date, value: centsToAmount(sum) }
  })

  return { chart, warnings }
}

// ---------------------------------------------------------------------------
//  Performance
// ---------------------------------------------------------------------------

export interface MappedPerformance {
  /** The period the answer covers: `ALL` for a `max` (or undefined) request, `1Y` for a `1Y` request. */
  readonly period: PerformancePeriod
  /**
   * The `PortfolioPerformance.performance` block, present only when TWR may be reported.
   * `netPerformancePercentage` is a fraction, as Balancr's shape and `reportedTwrBp` expect.
   * It is NOT converted here: `reportedTwrBp` does the one `toBp`, so the figure is converted
   * exactly once on its way to basis points.
   */
  readonly performance?: { netPerformancePercentage: number } | undefined
  readonly warnings: string[]
}

/**
 * Checks the answer's window against the range asked (finding 3). Throws a `shape` error naming
 * the field, never a value. Dates must be real calendar dates (finding 7).
 */
function assertPerformanceWindow(
  range: 'max' | '1Y',
  performance: WealthfolioPerformance,
  firstActivityDate: string | undefined,
): void {
  const start = performance.periodStartDate
  const end = performance.periodEndDate
  if (start === null || start === undefined || end === null || end === undefined) {
    throw shape('get_performance.periodStartDate or periodEndDate is missing, so the window cannot be checked')
  }
  if (!isRealCalendarDate(start)) throw shape('get_performance.periodStartDate is not a real calendar date')
  if (!isRealCalendarDate(end)) throw shape('get_performance.periodEndDate is not a real calendar date')

  if (range === 'max') {
    if (firstActivityDate === undefined) {
      throw new WealthfolioError(
        'refused: range max needs the first activity date, so the full history can be confirmed',
        '/mcp',
        'refused',
      )
    }
    if (!isRealCalendarDate(firstActivityDate)) {
      throw new WealthfolioError('refused: the first activity date is not a real calendar date', '/mcp', 'refused')
    }
    if (start > firstActivityDate) {
      throw shape('get_performance is not the full history: its window starts after the first activity date')
    }
    return
  }
  // 1Y: the window must be one calendar year. Feb 29 minus a year is Feb 28, so the expected
  // start is computed on the calendar rather than by editing the year string.
  const endDate = new Date(`${end}T00:00:00Z`)
  const expected = new Date(Date.UTC(endDate.getUTCFullYear() - 1, endDate.getUTCMonth(), endDate.getUTCDate()))
  if (expected.getUTCMonth() !== endDate.getUTCMonth()) {
    // Feb 29 in a leap year: the day overflowed into March; the calendar-correct day is Feb 28.
    expected.setUTCDate(0)
  }
  if (start !== expected.toISOString().slice(0, 10)) {
    throw shape('get_performance is not a one-year window')
  }
}

/**
 * The portfolio's time-weighted return over the full history, or over one year (finding 3).
 *
 * `range` undefined or `max` maps to `ALL` and needs `firstActivityDate`. `1Y` maps to `1Y`. Any
 * other range throws, and never maps to `ALL`. See `assertPerformanceWindow` for the window rule.
 * `returns.twr` is the cumulative figure, a fraction; `annualizedTwr` is never read. TWR is
 * omitted, with a warning, when `dataQuality.status` is anything but `ok`, when the figure is
 * null, or when any account is excluded (D5).
 */
export function mapPerformance(input: {
  readonly baseCurrency: string
  /** `undefined` or `max` for the full history, `1Y` for the trailing year. Anything else throws. */
  readonly range: string | undefined
  readonly performance: WealthfolioPerformance
  /** The `get_accounts` answer the portfolio was built from. Exclusions are derived from it. */
  readonly accounts: WealthfolioAccounts
  /**
   * The earliest activity date across the included accounts (YYYY-MM-DD), supplied by the caller
   * from its own activity data. Required for `max`: the answer's `periodStartDate` must be on or
   * before it, or the window is not the full history.
   */
  readonly firstActivityDate?: string | undefined
}): MappedPerformance {
  assertBaseCurrency(input.baseCurrency)
  // The period requested, validated against the answer's window. The answer carries
  // `periodStartDate` and `periodEndDate` but no `period` label, so the window is checked against
  // what was asked:
  //  - `max` or undefined: the answer must start on or before the earliest activity date. The
  //    caller must supply that date. Without it, `max` is refused, because the mapper cannot
  //    tell a full-history answer from a trailing one.
  //  - `1Y`: the answer must span one year, from one year before its end date to that end date.
  //  - any other range: refused. It is never mapped to `ALL`.
  const range = input.range ?? 'max'
  if (range !== 'max' && range !== '1Y') {
    // Fixed text: the range is not echoed, and nothing is ever mapped to ALL by default.
    throw new WealthfolioError(
      'refused: only the full history (range max) and one year (1Y) have a Wealthfolio mapping',
      '/mcp',
      'refused',
    )
  }
  const period: PerformancePeriod = range === 'max' ? 'ALL' : '1Y'
  checkCurrency('get_performance.currency', input.performance.currency, input.baseCurrency, true)
  assertPerformanceWindow(range, input.performance, input.firstActivityDate)

  const warnings: string[] = []
  const omit = (reason: string): MappedPerformance => {
    warnings.push(reason)
    return { period, performance: undefined, warnings }
  }

  if (includedAccounts(input.accounts).excludedCount > 0) {
    return omit('TWR omitted: an account is excluded, so the portfolio return is not the same as the included total')
  }
  if (input.performance.dataQuality?.status !== 'ok') {
    return omit('TWR omitted: get_performance reports its data quality is not ok')
  }
  const twr = input.performance.returns?.twr
  if (twr === null || twr === undefined) {
    return omit('TWR omitted: get_performance reports no time-weighted return')
  }
  return { period, performance: { netPerformancePercentage: twr }, warnings }
}
