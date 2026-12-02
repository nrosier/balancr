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

## Per-account captures for the readers (PR-4C, `accounts-set`)

Captured from the same throwaway 3.13.1 instance and token, with the same redactions as above,
then replayed by the fake server in `accounts-set` mode. The fake serves a file only when the
request's arguments match its `request.body.params.arguments` exactly, and only in that mode
(`scripts/fake-backend/wealthfolio-server.ts`). Every other mode keeps its old answers.

**Capture date: `2026-12-02`.** A reader test sets its fake clock to this date. The
valuation windows walk backwards from it.

**Dataset (all invented).** Base currency EUR, timezone UTC. Asset symbols and ISINs are
the same in every file that mentions them: `get_holdings`, `get_asset` and
`get_asset_taxonomy_assignments` agree on the asset id, symbol and ISIN.

- Account A, SECURITIES, EUR, included. First activity 2024-08-01, monthly deposits and buys
  to 2026-12-01. 854 days of history (inclusive) at the capture date. Holds five securities and cash
  (EUR 7161.88 and USD -973.77). Holdings: `ZZALPHA` (EQUITY, ISIN `ZZ0000001014`),
  `ZZBONDB` (FIXED_INCOME, ISIN `ZZ0000002020`), `ZZMIXED` (EQUITY 6000 and FIXED_INCOME 4000
  basis points, ISIN `ZZ0000003036`), `ZZUNCLS` (no asset class, ISIN `ZZ0000004042`) and
  `ZZSHARE` (USD, ISIN `ZZ0000005056`, also held in B under the same asset id).
- Account B, SECURITIES, USD, included. First activity 2025-11-15, then monthly buys that
  leave the USD cash negative (USD -1089.58). Holds `ZZSHARE` and `ZZNOISIN` (USD, no ISIN).
- Account C, SECURITIES, EUR, ARCHIVED (`isActive` true, `isArchived` true in
  `get_accounts` with the two flags). First activity 2026-03-01. Holds `ZZARCHV` and EUR 420 cash.
- Account D, SECURITIES, EUR, included. 105 small holdings `ZZD001` to `ZZD105`, no ISIN,
  and EUR 2422 cash. `get_holdings` returns the first 100 rows, `truncated` true,
  `originalCount` 106 (105 securities plus one cash row). The other five assets are still
  captured by `get_asset` and taxonomy, because they are in the dataset.
- Cross-check at the capture date: A holdings sum to EUR 7245.64 and its cash to EUR 6275.75,
  total 13521.38, which is the `get_valuation_history` value for A on 2026-12-02. B: holdings
  1236.58 plus cash -991.52 is 245.06, the B value on that date. C: 80 plus 420 is 500.
  The value for D is not captured.
- Two roundings of A's total: the accounts list reports the whole-cent row sum (A: 13521.39),
  while the valuation history chart reports Wealthfolio's own rounding of the unrounded total
  (A: 13521.38). The difference is expected and pinned by the reader tests.
- FX: USD to EUR 0.91, a manual rate set in the throwaway instance.
- Tickers are new (`ZZALPHA` and the rest). They do not reuse `ZZ00000000036` or the other
  spike tickers, so no older capture is involved.

**Valuation windows.** Each window is 400 days, contiguous, walking back from the capture
date. Requests use `accountId` and `startDate`/`endDate` as the client sends them.

| Account | Window | Dates | Rows |
| --- | --- | --- | --- |
| A | 1 | 2025-10-29 to 2026-12-02 | 400, ends on the capture date |
| A | 2 | 2024-09-24 to 2025-10-28 | 400 |
| A | 3 | 2023-08-21 to 2024-09-23 | 54, starts at the first activity 2024-08-01 |
| A | 4 | 2022-07-17 to 2023-08-20 | 0, entirely before the first activity |
| B | 1 | 2025-10-29 to 2026-12-02 | 383, starts at 2025-11-15 |
| B | 2 | 2024-09-24 to 2025-10-28 | 0, before the first activity |
| C | 1 | 2025-10-29 to 2026-12-02 | 277, starts at 2026-03-01 |
| C | 2 | 2024-09-24 to 2025-10-28 | 0, before the first activity |

**Performance.** `get_performance` for A (`ALL` and `1Y`), B (`ALL`) and all accounts
(`ALL`, `accountId` omitted). The per-account `ALL` periods start at each account's first
activity date.

**Known differences (accepted).**

- The `get_holdings` capture for account C has no `dayChangeBase` key on its row. The other
  accounts' rows have it.
- The `get_asset` capture for ZZARCHV has no top-level `holdings` key. The other `get_asset`
  captures have it.
- The dataset was seeded by hand against the synthetic instance. Its activity list is NOT
  recorded in the repo, so the captures are committed as-is and are not exactly reproducible
  from the repo. A reproducible seed script is a follow-up.

**Files.** One row per file. The note is the one in the file.

| File | Covers |
| --- | --- |
| `mcp-tools-call-get_accounts-accounts-set-include-hidden-archived.json` | includeHidden and includeArchived true. Account C is listed with isArchived true. |
| `mcp-tools-call-get_accounts-accounts-set.json` | Default arguments: no includeHidden or includeArchived. The archived account C is left out. |
| `mcp-tools-call-get_asset-accounts-set-zzalpha.json` | get_asset for ZZALPHA, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzarchv.json` | get_asset for ZZARCHV, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzbondb.json` | get_asset for ZZBONDB, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd001.json` | get_asset for ZZD001, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd002.json` | get_asset for ZZD002, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd003.json` | get_asset for ZZD003, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd004.json` | get_asset for ZZD004, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd005.json` | get_asset for ZZD005, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd006.json` | get_asset for ZZD006, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd007.json` | get_asset for ZZD007, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd008.json` | get_asset for ZZD008, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd009.json` | get_asset for ZZD009, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd010.json` | get_asset for ZZD010, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd011.json` | get_asset for ZZD011, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd012.json` | get_asset for ZZD012, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd013.json` | get_asset for ZZD013, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd014.json` | get_asset for ZZD014, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd015.json` | get_asset for ZZD015, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd016.json` | get_asset for ZZD016, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd017.json` | get_asset for ZZD017, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd018.json` | get_asset for ZZD018, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd019.json` | get_asset for ZZD019, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd020.json` | get_asset for ZZD020, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd021.json` | get_asset for ZZD021, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd022.json` | get_asset for ZZD022, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd023.json` | get_asset for ZZD023, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd024.json` | get_asset for ZZD024, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd025.json` | get_asset for ZZD025, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd026.json` | get_asset for ZZD026, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd027.json` | get_asset for ZZD027, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd028.json` | get_asset for ZZD028, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd029.json` | get_asset for ZZD029, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd030.json` | get_asset for ZZD030, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd031.json` | get_asset for ZZD031, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd032.json` | get_asset for ZZD032, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd033.json` | get_asset for ZZD033, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd034.json` | get_asset for ZZD034, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd035.json` | get_asset for ZZD035, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd036.json` | get_asset for ZZD036, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd037.json` | get_asset for ZZD037, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd038.json` | get_asset for ZZD038, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd039.json` | get_asset for ZZD039, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd040.json` | get_asset for ZZD040, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd041.json` | get_asset for ZZD041, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd042.json` | get_asset for ZZD042, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd043.json` | get_asset for ZZD043, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd044.json` | get_asset for ZZD044, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd045.json` | get_asset for ZZD045, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd046.json` | get_asset for ZZD046, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd047.json` | get_asset for ZZD047, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd048.json` | get_asset for ZZD048, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd049.json` | get_asset for ZZD049, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd050.json` | get_asset for ZZD050, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd051.json` | get_asset for ZZD051, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd052.json` | get_asset for ZZD052, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd053.json` | get_asset for ZZD053, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd054.json` | get_asset for ZZD054, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd055.json` | get_asset for ZZD055, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd056.json` | get_asset for ZZD056, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd057.json` | get_asset for ZZD057, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd058.json` | get_asset for ZZD058, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd059.json` | get_asset for ZZD059, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd060.json` | get_asset for ZZD060, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd061.json` | get_asset for ZZD061, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd062.json` | get_asset for ZZD062, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd063.json` | get_asset for ZZD063, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd064.json` | get_asset for ZZD064, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd065.json` | get_asset for ZZD065, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd066.json` | get_asset for ZZD066, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd067.json` | get_asset for ZZD067, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd068.json` | get_asset for ZZD068, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd069.json` | get_asset for ZZD069, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd070.json` | get_asset for ZZD070, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd071.json` | get_asset for ZZD071, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd072.json` | get_asset for ZZD072, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd073.json` | get_asset for ZZD073, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd074.json` | get_asset for ZZD074, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd075.json` | get_asset for ZZD075, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd076.json` | get_asset for ZZD076, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd077.json` | get_asset for ZZD077, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd078.json` | get_asset for ZZD078, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd079.json` | get_asset for ZZD079, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd080.json` | get_asset for ZZD080, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd081.json` | get_asset for ZZD081, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd082.json` | get_asset for ZZD082, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd083.json` | get_asset for ZZD083, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd084.json` | get_asset for ZZD084, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd085.json` | get_asset for ZZD085, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd086.json` | get_asset for ZZD086, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd087.json` | get_asset for ZZD087, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd088.json` | get_asset for ZZD088, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd089.json` | get_asset for ZZD089, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd090.json` | get_asset for ZZD090, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd091.json` | get_asset for ZZD091, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd092.json` | get_asset for ZZD092, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd093.json` | get_asset for ZZD093, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd094.json` | get_asset for ZZD094, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd095.json` | get_asset for ZZD095, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd096.json` | get_asset for ZZD096, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd097.json` | get_asset for ZZD097, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd098.json` | get_asset for ZZD098, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd099.json` | get_asset for ZZD099, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd100.json` | get_asset for ZZD100, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd101.json` | get_asset for ZZD101, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd102.json` | get_asset for ZZD102, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd103.json` | get_asset for ZZD103, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd104.json` | get_asset for ZZD104, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzd105.json` | get_asset for ZZD105, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzmixed.json` | get_asset for ZZMIXED, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zznoisin.json` | get_asset for ZZNOISIN, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzshare.json` | get_asset for ZZSHARE, by assetId. |
| `mcp-tools-call-get_asset-accounts-set-zzuncls.json` | get_asset for ZZUNCLS, by assetId. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzalpha.json` | Taxonomy assignments for ZZALPHA; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzarchv.json` | Taxonomy assignments for ZZARCHV; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzbondb.json` | Taxonomy assignments for ZZBONDB; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd001.json` | Taxonomy assignments for ZZD001; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd002.json` | Taxonomy assignments for ZZD002; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd003.json` | Taxonomy assignments for ZZD003; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd004.json` | Taxonomy assignments for ZZD004; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd005.json` | Taxonomy assignments for ZZD005; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd006.json` | Taxonomy assignments for ZZD006; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd007.json` | Taxonomy assignments for ZZD007; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd008.json` | Taxonomy assignments for ZZD008; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd009.json` | Taxonomy assignments for ZZD009; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd010.json` | Taxonomy assignments for ZZD010; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd011.json` | Taxonomy assignments for ZZD011; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd012.json` | Taxonomy assignments for ZZD012; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd013.json` | Taxonomy assignments for ZZD013; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd014.json` | Taxonomy assignments for ZZD014; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd015.json` | Taxonomy assignments for ZZD015; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd016.json` | Taxonomy assignments for ZZD016; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd017.json` | Taxonomy assignments for ZZD017; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd018.json` | Taxonomy assignments for ZZD018; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd019.json` | Taxonomy assignments for ZZD019; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd020.json` | Taxonomy assignments for ZZD020; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd021.json` | Taxonomy assignments for ZZD021; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd022.json` | Taxonomy assignments for ZZD022; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd023.json` | Taxonomy assignments for ZZD023; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd024.json` | Taxonomy assignments for ZZD024; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd025.json` | Taxonomy assignments for ZZD025; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd026.json` | Taxonomy assignments for ZZD026; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd027.json` | Taxonomy assignments for ZZD027; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd028.json` | Taxonomy assignments for ZZD028; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd029.json` | Taxonomy assignments for ZZD029; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd030.json` | Taxonomy assignments for ZZD030; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd031.json` | Taxonomy assignments for ZZD031; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd032.json` | Taxonomy assignments for ZZD032; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd033.json` | Taxonomy assignments for ZZD033; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd034.json` | Taxonomy assignments for ZZD034; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd035.json` | Taxonomy assignments for ZZD035; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd036.json` | Taxonomy assignments for ZZD036; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd037.json` | Taxonomy assignments for ZZD037; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd038.json` | Taxonomy assignments for ZZD038; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd039.json` | Taxonomy assignments for ZZD039; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd040.json` | Taxonomy assignments for ZZD040; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd041.json` | Taxonomy assignments for ZZD041; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd042.json` | Taxonomy assignments for ZZD042; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd043.json` | Taxonomy assignments for ZZD043; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd044.json` | Taxonomy assignments for ZZD044; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd045.json` | Taxonomy assignments for ZZD045; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd046.json` | Taxonomy assignments for ZZD046; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd047.json` | Taxonomy assignments for ZZD047; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd048.json` | Taxonomy assignments for ZZD048; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd049.json` | Taxonomy assignments for ZZD049; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd050.json` | Taxonomy assignments for ZZD050; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd051.json` | Taxonomy assignments for ZZD051; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd052.json` | Taxonomy assignments for ZZD052; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd053.json` | Taxonomy assignments for ZZD053; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd054.json` | Taxonomy assignments for ZZD054; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd055.json` | Taxonomy assignments for ZZD055; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd056.json` | Taxonomy assignments for ZZD056; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd057.json` | Taxonomy assignments for ZZD057; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd058.json` | Taxonomy assignments for ZZD058; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd059.json` | Taxonomy assignments for ZZD059; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd060.json` | Taxonomy assignments for ZZD060; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd061.json` | Taxonomy assignments for ZZD061; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd062.json` | Taxonomy assignments for ZZD062; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd063.json` | Taxonomy assignments for ZZD063; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd064.json` | Taxonomy assignments for ZZD064; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd065.json` | Taxonomy assignments for ZZD065; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd066.json` | Taxonomy assignments for ZZD066; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd067.json` | Taxonomy assignments for ZZD067; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd068.json` | Taxonomy assignments for ZZD068; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd069.json` | Taxonomy assignments for ZZD069; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd070.json` | Taxonomy assignments for ZZD070; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd071.json` | Taxonomy assignments for ZZD071; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd072.json` | Taxonomy assignments for ZZD072; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd073.json` | Taxonomy assignments for ZZD073; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd074.json` | Taxonomy assignments for ZZD074; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd075.json` | Taxonomy assignments for ZZD075; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd076.json` | Taxonomy assignments for ZZD076; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd077.json` | Taxonomy assignments for ZZD077; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd078.json` | Taxonomy assignments for ZZD078; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd079.json` | Taxonomy assignments for ZZD079; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd080.json` | Taxonomy assignments for ZZD080; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd081.json` | Taxonomy assignments for ZZD081; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd082.json` | Taxonomy assignments for ZZD082; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd083.json` | Taxonomy assignments for ZZD083; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd084.json` | Taxonomy assignments for ZZD084; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd085.json` | Taxonomy assignments for ZZD085; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd086.json` | Taxonomy assignments for ZZD086; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd087.json` | Taxonomy assignments for ZZD087; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd088.json` | Taxonomy assignments for ZZD088; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd089.json` | Taxonomy assignments for ZZD089; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd090.json` | Taxonomy assignments for ZZD090; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd091.json` | Taxonomy assignments for ZZD091; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd092.json` | Taxonomy assignments for ZZD092; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd093.json` | Taxonomy assignments for ZZD093; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd094.json` | Taxonomy assignments for ZZD094; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd095.json` | Taxonomy assignments for ZZD095; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd096.json` | Taxonomy assignments for ZZD096; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd097.json` | Taxonomy assignments for ZZD097; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd098.json` | Taxonomy assignments for ZZD098; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd099.json` | Taxonomy assignments for ZZD099; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd100.json` | Taxonomy assignments for ZZD100; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd101.json` | Taxonomy assignments for ZZD101; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd102.json` | Taxonomy assignments for ZZD102; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd103.json` | Taxonomy assignments for ZZD103; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd104.json` | Taxonomy assignments for ZZD104; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzd105.json` | Taxonomy assignments for ZZD105; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzmixed.json` | Taxonomy assignments for ZZMIXED; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zznoisin.json` | Taxonomy assignments for ZZNOISIN; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzshare.json` | Taxonomy assignments for ZZSHARE; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_asset_taxonomy_assignments-accounts-set-zzuncls.json` | Taxonomy assignments for ZZUNCLS; assetQuery is the asset id, as the client sends it. |
| `mcp-tools-call-get_cash_balances-accounts-set-account-a.json` | Account A only. |
| `mcp-tools-call-get_cash_balances-accounts-set-account-b.json` | Account B only. |
| `mcp-tools-call-get_cash_balances-accounts-set-account-c.json` | Account C only (archived). |
| `mcp-tools-call-get_cash_balances-accounts-set.json` | All accounts. The archived account C is not listed. |
| `mcp-tools-call-get_holdings-accounts-set-account-a.json` | Account A, viewMode table. |
| `mcp-tools-call-get_holdings-accounts-set-account-b.json` | Account B, viewMode table. |
| `mcp-tools-call-get_holdings-accounts-set-account-c.json` | Account C, viewMode table. |
| `mcp-tools-call-get_holdings-accounts-set-account-d.json` | Account D, viewMode table. |
| `mcp-tools-call-get_performance-accounts-set-account-a-1y.json` | Account A, period 1Y. |
| `mcp-tools-call-get_performance-accounts-set-account-a-all.json` | Account A, period ALL. |
| `mcp-tools-call-get_performance-accounts-set-account-b-all.json` | Account B, period ALL. |
| `mcp-tools-call-get_performance-accounts-set-all-accounts-all.json` | All accounts (accountId omitted), period ALL. |
| `mcp-tools-call-get_valuation_history-accounts-set-account-a-window-1.json` | Account A, the 400-day window ending on the capture date (2026-12-02). |
| `mcp-tools-call-get_valuation_history-accounts-set-account-a-window-2.json` | Account A, the next older contiguous 400-day window. |
| `mcp-tools-call-get_valuation_history-accounts-set-account-a-window-3.json` | Account A, the next older window. It straddles the first activity (2024-08-01): rows start on that date. |
| `mcp-tools-call-get_valuation_history-accounts-set-account-a-window-4-before-first-activity.json` | Account A, the next older window, entirely before the first activity. Empty answer. |
| `mcp-tools-call-get_valuation_history-accounts-set-account-b-window-1.json` | Account B, the 400-day window ending on the capture date. |
| `mcp-tools-call-get_valuation_history-accounts-set-account-b-window-2-before-first-activity.json` | Account B, the next older window, entirely before the first activity (2025-11-15). Empty answer. |
| `mcp-tools-call-get_valuation_history-accounts-set-account-c-window-1.json` | Account C (archived), the 400-day window ending on the capture date. |
| `mcp-tools-call-get_valuation_history-accounts-set-account-c-window-2-before-first-activity.json` | Account C (archived), the next older window, entirely before the first activity (2026-03-01). Empty answer. |
