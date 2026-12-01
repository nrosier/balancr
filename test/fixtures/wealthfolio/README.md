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

A scan of the directory for the PAT prefix, the bearer scheme, the JWT prefix, the login
keyword, the at-sign, loopback and local host names, cookie headers, and any hostname
other than `example.invalid` finds nothing in the JSON fixtures.
