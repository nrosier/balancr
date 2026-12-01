# Wealthfolio MCP fixtures (synthetic)

Captured for the #657 spike. Wealthfolio server **3.13.1**, Docker image
`wealthfolio/wealthfolio:3.13.1` (arm64 digest `sha256:a51bf084…3336e`; the tag also
exists on Docker Hub as `wealthfolio/wealthfolio:3.13.1`).

These are **synthetic captures from a throwaway local instance**. No real portfolio,
account, instrument, name, amount or credential is in this directory.

## What the fixtures show

Each file is pretty JSON: `note`, `request` (method, URL, headers, exact body) and
`response` (status, headers, body). For SSE replies, `response.sseFramingBeforeMessage`
holds the `data:`/`id:`/`retry:` lines before the JSON-RPC message, and `response.body`
is the parsed JSON-RPC message.

| File | Covers |
| --- | --- |
| `healthz.json`, `readyz.json` | Liveness and readiness, no auth |
| `mcp-initialize.json` | `initialize`, protocol 2025-03-26, `serverInfo.version` |
| `mcp-notifications-initialized.json` | `notifications/initialized` (202, empty body) |
| `mcp-tools-list.json` | Full `tools/list` for a token with the 8 read scopes |
| `mcp-tools-call-get_accounts.json` | `includeHidden` and `includeArchived` true |
| `mcp-tools-call-get_holdings.json` | `accountId`, `viewMode: table` |
| `mcp-tools-call-get_holdings-over-100.json` | 108 securities seeded, all accounts (truncation at 100; originalCount 109 includes cash rows) |
| `mcp-tools-call-get_asset.json` | One `assetId`, `isin` filled from metadata |
| `mcp-tools-call-get_asset_allocation.json` | `groupBy: class` |
| `mcp-tools-call-get_cash_balances.json` | All accounts |
| `mcp-tools-call-get_valuation_history.json` | 501 daily points, returns first 400 |
| `mcp-tools-call-get_performance.json` | `period: 1Y` |
| `mcp-sessionless-2026-07-28-*.json` | Protocol 2026-07-28, no session header |
| `mcp-negative-write-tool-denied.json` | `commit_account_change` with a read-only token |
| `mcp-negative-unknown-tool.json` | Unknown tool name |
| `mcp-negative-no-auth.json` | `/mcp` with no `Authorization` header |
| `rest-negative-bearer-pat.json` | `GET /api/v1/accounts` with a PAT bearer |
| `mcp-tools-list-get_asset_taxonomy_assignments.json` | `tools/list` trimmed to the one tool added to the allowlist (exact `inputSchema`) |
| `mcp-tools-call-get_asset_taxonomy_assignments-{equity,fixed_income,commodities,alternatives,digital_assets}.json` | One asset per class, `assetQuery` is a ticker |
| `mcp-tools-call-get_asset_taxonomy_assignments-multi-class.json` | One asset with two class rows (6000 and 4000 basis points) |
| `mcp-tools-call-get_asset_taxonomy_assignments-unclassified.json` | Asset with no assignments |
| `mcp-tools-call-get_asset_taxonomy_assignments-{taxonomy-filter,asset-id,unknown-asset}.json` | `taxonomyId` filter, query by asset ID, query that matches nothing |
| `mcp-tools-call-get_asset_allocation-class.json` | `groupBy: class` with all classes, cash and unknown present |
| `mcp-tools-call-get_asset_allocation-drilldown-class-*.json` | Drill-down with `taxonomyId` and `categoryId` for each class, `CASH` and `__UNKNOWN__` |
| `mcp-tools-call-get_asset_allocation-incomplete-valuation.json` | Allocation while one holding has no price (tool error) |
| `mcp-tools-call-get_valuation_history-before-first-activity.json` | Window entirely before the first activity |
| `mcp-tools-call-get_valuation_history-straddling-first-activity.json` | Window around the first activity |
| `mcp-tools-call-get_valuation_history-{account-without-activity,reversed-window,null-money}.json` | Empty account, `startDate` after `endDate`, window while a holding is unpriced |
| `mcp-tools-call-get_holdings-all-classes.json`, `-treemap-all-classes.json` | Account with a position in every class, `table` and `treemap` |
| `mcp-tools-call-get_holdings-empty-account.json` | Account with no activity |
| `mcp-tools-call-get_holdings-null-money*.json` | Unpriced holding, one account and all accounts |
| `mcp-tools-call-get_asset-null-money-latest-quote.json` | `get_asset` for the unpriced holding (`missingReason`) |
| `mcp-tools-call-get_cash_balances-cash-account.json` | CASH account only |
| `mcp-tools-call-get_cash_balances-all-accounts-clean.json`, `-null-base-total.json` | All accounts, and with a currency that has no FX rate |

## Findings from the taxonomy and edge-case captures (PR-0B)

Same instance and conventions as above, plus extra accounts and assets (all invented).
The token had the 8 read scopes: `accounts:read`, `activities:read`, `classification:read`,
`financial-planning:read`, `health:read`, `holdings:read`, `performance:read`,
`spending:read`, with an expiry. `get_asset_taxonomy_assignments` needs `classification:read`.

**Per-holding classification.** `get_holdings` has no asset-class field. Its only type field is
`instrumentType` (the instrument kind, `EQUITY`, `BOND`, `CRYPTO`), and a commodity ETF, an
alternative fund and an unclassified asset all report `EQUITY`. The class comes from
`get_asset_taxonomy_assignments` (input `assetQuery`, required, an asset ID, ticker or name;
optional `taxonomyId`). The result is `assetQuery`, `resolvedAsset` (`assetId`, `symbol`,
`name`, `instrumentType`, `currency`, `matchedBy`) and `assignments[]` with `assignmentId`,
`taxonomyId`, `taxonomyName`, `categoryId`, `categoryName`, `categoryKey`, `weightBasisPoints`
and `source` (`AUTO` or `MANUAL`). The class taxonomy is `taxonomyId: asset_classes`; a second
taxonomy `instrument_type` is returned alongside it unless filtered. Allocation drill-down
(`get_asset_allocation` with `categoryId`) lists holdings per class with `symbol`, `name`,
`value`, `weight`, but only after a class call has given the category IDs.

**Categories.** Root classes in `asset_classes`: `EQUITY`, `FIXED_INCOME`, `REAL_ESTATE`,
`COMMODITIES`, `ALTERNATIVES`, `DIGITAL_ASSETS`, `CASH`. Each has children (for example
`COMM_PRECIOUS_GOLD`, `FI_SOVEREIGN`). The allocation call also reports `__UNKNOWN__` for value
with no class. Cash is its own `CASH` category. In the allocation output the root IDs are
`COMMODITIES` and `DIGITAL_ASSETS` (plural, not Ghostfolio's `COMMODITY`).

**Several classes per asset.** Yes. `asset_classes` is not single-select. Weights are integer
basis points and one taxonomy sums to 10000 (6000 plus 4000 in the capture). Allocation splits
the asset's value across the classes by weight. `risk_category` and `instrument_type` are
single-select. Auto-classification sets one class from the instrument type: `EQUITY` for
stocks and ETFs, `FIXED_INCOME` for bonds, `DIGITAL_ASSETS` for crypto. `COMMODITIES` and
`ALTERNATIVES` appeared only when set by hand (`source: MANUAL`). A commodity ETF is `EQUITY`
until someone changes it.

**Unclassified asset.** `get_asset_taxonomy_assignments` returns `assignments: []` with
`resolvedAsset` filled, not an error. Allocation puts its value under `__UNKNOWN__`. A query
that matches no asset is `result.isError: true` with HTTP 200.

**Pre-activity history.** `get_valuation_history` over a window entirely before the first
activity returns `valuations: []`, HTTP 200, no error and no zero rows. A window straddling
the first activity starts at the first activity date (days before it are absent). An account
with no activity and a reversed window also return `[]`.

**Null money.** Produced two ways. A holding with `quoteMode: MARKET` and no stored quote has
`marketValueBase`, `marketValueLocal`, `unrealizedGainBase`, `totalGainBase`, `totalGainPct`,
`totalReturnBase`, `totalReturnPct`, `unrealizedGainPct` and `weight` null (the `price` and
`unrealizedGainBase` keys may be absent from the row), and the response `totalValue` is null,
also in the all-accounts call. `get_asset` shows `latestQuote.close` null with a
`missingReason`. `get_asset_allocation` then fails with `isError: true` ("allocation valuation
is incomplete") rather than returning partial numbers. A cash account in a currency with no FX
rate has `totalBaseCurrency: null` and `grandTotalBase: null` in `get_cash_balances`, with the
per-currency `amount` still present. `get_valuation_history` keeps returning numbers but silently counts the
unpriced holding as zero: `totalValue` drops by the purchase cost while `netContribution` does not.

**Other.** `get_holdings` sets `truncated: true` with `originalCount` above the row count
here as well (cash rows count). A USD buy with no USD deposit gives a negative USD cash
balance, which is converted into the base total.

## Protocol fallback trigger (PR-3)

No capture shows a server refusing a sessionless 2026-07-28 call: the 3.13.1 instance
accepts both dialects. The client (`src/adapters/wealthfolio/client.ts`) therefore uses a
deliberately conservative trigger that no fixture proves. It falls back to the 2025-03-26
`initialize` handshake only when the sessionless reply is HTTP 400, 404 or 406, or a
JSON-RPC error whose message mentions `protocol`, `session` or `initialize`. A 401, 403,
5xx, tool error, redirect or timeout never triggers it. The fake server
(`npm run fake:wealthfolio`, mode `session-required`) exercises that path by answering 400
or 404 to a call without a valid session id; those replies are written for the fake and are
not captures.

The `get_holdings` flag `truncated` is also set when only cash rows were left out (a
four-row account reports `truncated: true` with three rows returned), so the client treats
a list as capped only at 100 or more returned rows.

## Synthetic data

- Accounts: `Synthetic Brokerage` (SECURITIES, EUR), `Synthetic Cash Account` (CASH, EUR),
  and `Synthetic Bulk Account` (SECURITIES, EUR, used only for the >100-position test).
- Instruments: three invented equities with ISIN-shaped codes under the unassigned `ZZ`
  prefix (`ZZ00000000010`, `ZZ00000000028`, `ZZ00000000036`). Names are fictional
  ("Synthetic Index Fund A", "Synthetic Govt Bond B", "Synthetic Corp Gamma"). The 105
  extra positions are `ZZBULK0001` to `ZZBULK0105`.
- Activity: monthly deposits and buys from 2025-07-19 to 2026-12-01 (about 500 days).
- Prices: manual quote mode, synthetic closes. Base currency EUR.
- Settings: base currency EUR, timezone UTC.

## Redactions

- The read-only PAT is never recorded. Its `Authorization` value is shown as
  `<redacted: read-only personal access token>`, and the raw token value does not appear.
- The `Mcp-Session-Id` value is replaced with `00000000-0000-4000-8000-000000000001`.
- Every server-generated UUID (accounts, assets, activities, token row, audit rows) is
  replaced by a stable placeholder `00000000-0000-4000-8000-NNNNNNNNNNNN`. Placeholders
  are consistent within one file set but do not map to the instance.
- Each request URL is `https://example.invalid/...`. The throwaway instance was bound to a
  loopback address on a throwaway port, which is not recorded. No other host appears.
- Timestamps are the throwaway instance's own times and are kept as-is.
- No login credential, hash, secret key, cookie or session token is written, and the
  auth flow is not captured.

The PR-0B captures use the same redactions. A scan of the directory for the PAT prefix, the bearer scheme, the JWT prefix, the login
keyword, the at-sign, loopback and local host names, cookie headers, and any hostname
other than `example.invalid` finds nothing in the JSON fixtures.
