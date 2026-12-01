/**
 * Response shapes for the eight Wealthfolio MCP tools Balancr reads (#657).
 *
 * Wealthfolio is read through its MCP endpoint with a read-only personal access token
 * (see `client.ts`). The payloads below were captured from a throwaway 3.13.1 instance
 * and are committed under `test/fixtures/wealthfolio/`; that directory is the source of
 * truth for every field named here.
 *
 * Conventions, the same as `../ghostfolio/types.ts`:
 *
 *  - **Required fields are only the ones consumed.** Every object is `.loose()`, so a
 *    Wealthfolio release that adds fields does not take Balancr down.
 *  - **Money arrives as a number over MCP and as a string over REST.** The schemas take
 *    either, as a plain decimal, and hand back a finite number. Anything else (an
 *    exponent, a thousands separator, `NaN`) is refused rather than guessed at.
 *  - **Null is legal here and means nothing yet.** Wealthfolio reports an unpriced
 *    holding as `null` money, not as zero. These schemas let it through so that the
 *    probe can say so out loud, and so that the PR-4 mapping layer, not the parser,
 *    decides what a missing figure means. A parser that turned `null` into `0` would
 *    quietly shrink a portfolio.
 *
 * Nothing in this file touches the network.
 */
import { z } from 'zod'
import { PortfolioError } from '../portfolio/types.ts'

/**
 * Where a failure happened, so the probe can tell "Wealthfolio is not answering" from
 * "Wealthfolio answered with something we will not trust" without parsing messages.
 *
 *  - `config`: no URL or token saved, or a URL that is not http(s).
 *  - `network`: no HTTP exchange took place (DNS, refused, timeout, egress denied).
 *  - `redirect`: a 3xx. Never followed: the token must not travel to a `Location`.
 *  - `auth`: 401/403, the token was rejected.
 *  - `http`: any other non-2xx.
 *  - `rpc`: a JSON-RPC `error` object.
 *  - `tool`: a tool result with `isError: true`.
 *  - `protocol`: the reply is not a usable MCP reply (no matching message, bad framing).
 *  - `tooLarge`: the reply body passed the size cap (4 MiB); the read was cancelled.
 *  - `shape`: a valid reply whose payload does not match the schema.
 *  - `refused`: rejected locally, before any request, by the allowlist or an argument check.
 */
export type WealthfolioErrorKind =
  | 'config'
  | 'network'
  | 'redirect'
  | 'auth'
  | 'http'
  | 'rpc'
  | 'tool'
  | 'protocol'
  | 'tooLarge'
  | 'shape'
  | 'refused'

/**
 * The error every Wealthfolio call throws.
 *
 * **Never carries the token, the configured URL (or its query) or a raw response body.**
 * Messages are assembled from fixed strings, a status code, a tool name and, for a tool
 * error, the server's own message with the secrets scrubbed out and the length capped.
 * `path` is a label such as `/mcp tools/call get_accounts`, not the request URL.
 */
export class WealthfolioError extends PortfolioError {
  constructor(
    message: string,
    path: string,
    readonly kind: WealthfolioErrorKind,
    status?: number,
  ) {
    super(message, path, status)
    this.name = 'WealthfolioError'
  }
}

/** A plain decimal, with no exponent and no separators. */
const DECIMAL = /^-?\d+(?:\.\d+)?$/

/** A finite number, from a JSON number or a decimal string. */
const moneyValue = z.union([
  z.number().finite(),
  z
    .string()
    .trim()
    .regex(DECIMAL)
    .transform(Number)
    .pipe(z.number().finite()),
])

/** Required money. */
export const money = moneyValue
/** Money that Wealthfolio may report as null, or leave out. See the file comment. */
export const moneyOrNull = moneyValue.nullish()

// ---------------------------------------------------------------------------
//  JSON-RPC envelope and tool-call result
// ---------------------------------------------------------------------------

export const rpcMessageSchema = z
  .object({
    id: z.union([z.number(), z.string(), z.null()]).optional(),
    result: z.unknown().optional(),
    error: z
      .object({
        code: z.number().optional(),
        message: z.string().optional(),
      })
      .loose()
      .optional(),
  })
  .loose()
export type RpcMessage = z.infer<typeof rpcMessageSchema>

export const toolCallResultSchema = z
  .object({
    content: z
      .array(z.object({ type: z.string().optional(), text: z.string().optional() }).loose())
      .optional(),
    structuredContent: z.unknown().optional(),
    isError: z.boolean().nullish(),
  })
  .loose()

export const toolsListSchema = z
  .object({
    tools: z.array(
      z
        .object({
          name: z.string(),
          annotations: z.object({ readOnlyHint: z.boolean().optional() }).loose().nullish(),
        })
        .loose(),
    ),
    /** Present when the list is paged. The probe fails closed on it: unseen tools exist. */
    nextCursor: z.string().nullish(),
  })
  .loose()
export type WealthfolioToolList = z.infer<typeof toolsListSchema>

// ---------------------------------------------------------------------------
//  get_accounts
// ---------------------------------------------------------------------------

export const accountsResultSchema = z
  .object({
    accounts: z.array(
      z
        .object({
          id: z.string().min(1),
          name: z.string(),
          /** `SECURITIES`, `CASH`, ... Wealthfolio's own spelling. */
          accountType: z.string().nullish(),
          currency: z.string(),
          isActive: z.boolean().nullish(),
          isArchived: z.boolean().nullish(),
          trackingMode: z.string().nullish(),
          isDefault: z.boolean().nullish(),
        })
        .loose(),
    ),
  })
  .loose()
export type WealthfolioAccounts = z.infer<typeof accountsResultSchema>

// ---------------------------------------------------------------------------
//  get_holdings
// ---------------------------------------------------------------------------

/**
 * One holding row (`viewMode: table`).
 *
 * `instrumentType` is the instrument kind (`EQUITY`, `BOND`, `CRYPTO`), **not** an asset
 * class: a commodity ETF and an unclassified fund both say `EQUITY`. The class comes from
 * `get_asset_taxonomy_assignments`.
 */
export const holdingRowSchema = z
  .object({
    assetId: z.string().nullish(),
    symbol: z.string().nullish(),
    name: z.string().nullish(),
    account: z.string().nullish(),
    instrumentType: z.string().nullish(),
    holdingType: z.string().nullish(),
    quantity: money,
    price: moneyOrNull,
    /** The base currency (the answer's top-level `currency`), not the instrument's. The mapper does not read a holding's currency from here. */
    currency: z.string().nullish(),
    /** The instrument's own currency, which is the one its `price` is in. The mapper takes a holding's currency from here. */
    localCurrency: z.string().nullish(),
    fxRate: moneyOrNull,
    marketValueBase: moneyOrNull,
    marketValueLocal: moneyOrNull,
    costBasisBase: moneyOrNull,
    unrealizedGainBase: moneyOrNull,
    totalReturnBase: moneyOrNull,
    totalReturnPct: moneyOrNull,
    weight: moneyOrNull,
  })
  .loose()

/**
 * `truncated` and `originalCount` are how Wealthfolio says it capped the list at 100.
 *
 * Careful with `truncated`: it is `true` whenever `originalCount` exceeds the rows
 * returned, and `originalCount` counts cash rows that are not returned, so a four-row
 * account reports `truncated: true` with three rows. The real cap is
 * `holdings.length >= 100`. See `fetchHoldingsRaw`.
 */
export const holdingsResultSchema = z
  .object({
    holdings: z.array(holdingRowSchema),
    totalValue: moneyOrNull,
    /** The base currency. */
    currency: z.string().nullish(),
    accountScope: z.string().nullish(),
    truncated: z.boolean().nullish(),
    originalCount: z.number().int().nullish(),
  })
  .loose()
export type WealthfolioHoldings = z.infer<typeof holdingsResultSchema>

// ---------------------------------------------------------------------------
//  get_asset
// ---------------------------------------------------------------------------

export const assetResultSchema = z
  .object({
    asset: z
      .object({
        assetId: z.string().min(1),
        symbol: z.string().nullish(),
        name: z.string().nullish(),
        /** Present when the asset's metadata carries one. Balancr keys snapshots on it. */
        isin: z.string().nullish(),
        instrumentType: z.string().nullish(),
        quoteCurrency: z.string().nullish(),
        quoteMode: z.string().nullish(),
      })
      .loose(),
    latestQuote: z
      .object({
        date: z.string().nullish(),
        close: moneyOrNull,
        currency: z.string().nullish(),
        isStale: z.boolean().nullish(),
        /** Present when there is no price: `{ code, message }`. */
        missingReason: z.unknown().optional(),
      })
      .loose()
      .nullish(),
  })
  .loose()
export type WealthfolioAsset = z.infer<typeof assetResultSchema>

// ---------------------------------------------------------------------------
//  get_asset_allocation
// ---------------------------------------------------------------------------

/**
 * `groupBy: class` returns `allocations`; the drill-down (`categoryId` set) returns
 * `holdings` instead. One schema, both optional. An allocation that cannot be valued is
 * a tool error ("allocation valuation is incomplete"), not partial numbers.
 */
export const allocationResultSchema = z
  .object({
    allocations: z
      .array(
        z
          .object({
            /** `EQUITY`, `FIXED_INCOME`, `COMMODITIES`, `CASH`, `__UNKNOWN__`, ... */
            categoryId: z.string(),
            categoryName: z.string().nullish(),
            value: moneyOrNull,
            percentage: moneyOrNull,
          })
          .loose(),
      )
      .optional(),
    holdings: z
      .array(
        z
          .object({
            symbol: z.string().nullish(),
            name: z.string().nullish(),
            value: moneyOrNull,
            weight: moneyOrNull,
          })
          .loose(),
      )
      .optional(),
    totalValue: moneyOrNull,
    currency: z.string().nullish(),
    taxonomyId: z.string().nullish(),
  })
  .loose()
export type WealthfolioAllocation = z.infer<typeof allocationResultSchema>

// ---------------------------------------------------------------------------
//  get_asset_taxonomy_assignments
// ---------------------------------------------------------------------------

export const taxonomyAssignmentsResultSchema = z
  .object({
    resolvedAsset: z
      .object({
        assetId: z.string().min(1),
        symbol: z.string().nullish(),
        name: z.string().nullish(),
        instrumentType: z.string().nullish(),
        currency: z.string().nullish(),
      })
      .loose(),
    /** Empty for an unclassified asset. Several rows for a mixed fund. */
    assignments: z.array(
      z
        .object({
          taxonomyId: z.string(),
          categoryId: z.string(),
          categoryKey: z.string().nullish(),
          categoryName: z.string().nullish(),
          /** Integer basis points; one taxonomy sums to 10000. */
          weightBasisPoints: z.number().int().min(0).max(10_000),
          /** `AUTO` or `MANUAL`. */
          source: z.string().nullish(),
        })
        .loose(),
    ),
  })
  .loose()
export type WealthfolioTaxonomyAssignments = z.infer<typeof taxonomyAssignmentsResultSchema>

// ---------------------------------------------------------------------------
//  get_cash_balances
// ---------------------------------------------------------------------------

export const cashBalancesResultSchema = z
  .object({
    accounts: z.array(
      z
        .object({
          accountId: z.string().min(1),
          accountName: z.string().nullish(),
          accountCurrency: z.string().nullish(),
          balances: z.array(
            z.object({ currency: z.string(), amount: money }).loose(),
          ),
          status: z.string().nullish(),
          totalAccountCurrency: moneyOrNull,
          /** Null when a balance's currency has no FX rate to the base currency. */
          totalBaseCurrency: moneyOrNull,
        })
        .loose(),
    ),
    grandTotalBase: moneyOrNull,
    baseCurrency: z.string(),
  })
  .loose()
export type WealthfolioCashBalances = z.infer<typeof cashBalancesResultSchema>

// ---------------------------------------------------------------------------
//  get_valuation_history
// ---------------------------------------------------------------------------

/**
 * Daily points. A window entirely before the first activity returns `[]`, not zeros, and
 * a window that straddles it starts at the first activity date. Capped at 400 points:
 * `truncated` / `originalCount` say so, and the cap keeps the *earliest* 400.
 *
 * Wealthfolio counts an unpriced holding as zero here instead of returning null, so a
 * series can be silently low. The probe cannot see that; `get_holdings` is where an
 * unpriced holding shows.
 */
export const valuationHistoryResultSchema = z
  .object({
    valuations: z.array(
      z
        .object({
          date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          totalValue: moneyOrNull,
          netContribution: moneyOrNull,
          currency: z.string().nullish(),
        })
        .loose(),
    ),
    currency: z.string().nullish(),
    startDate: z.string().nullish(),
    endDate: z.string().nullish(),
    accountScope: z.string().nullish(),
    truncated: z.boolean().nullish(),
    originalCount: z.number().int().nullish(),
  })
  .loose()
export type WealthfolioValuationHistory = z.infer<typeof valuationHistoryResultSchema>

// ---------------------------------------------------------------------------
//  get_performance
// ---------------------------------------------------------------------------

export const performanceResultSchema = z
  .object({
    periodStartDate: z.string().nullish(),
    periodEndDate: z.string().nullish(),
    currency: z.string().nullish(),
    mode: z.string().nullish(),
    summary: z
      .object({
        amount: moneyOrNull,
        percent: moneyOrNull,
        quality: z.string().nullish(),
      })
      .loose()
      .nullish(),
    returns: z
      .object({
        /** Time-weighted return over the period, as a fraction (0.15 is 15 %). */
        twr: moneyOrNull,
        annualizedTwr: moneyOrNull,
      })
      .loose()
      .nullish(),
    dataQuality: z.object({ status: z.string().nullish() }).loose().nullish(),
  })
  .loose()
export type WealthfolioPerformance = z.infer<typeof performanceResultSchema>

/** The periods `get_performance` accepts (the tool's own enum). */
export const PERFORMANCE_PERIODS = ['1M', '3M', '6M', 'YTD', '1Y', 'ALL'] as const
export type PerformancePeriod = (typeof PERFORMANCE_PERIODS)[number]
