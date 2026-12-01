/**
 * What this adapter may ask Wealthfolio for, written down once.
 *
 * Two closed lists, and nothing else in the adapter names a JSON-RPC method or a tool.
 * `client.ts` checks both at runtime immediately before it opens a connection, and the
 * types make a value outside them a compile error, so adding a ninth tool is an edit to
 * this file, to `test/unit/wealthfolio-guard.test.ts` and to a reviewer's attention, not
 * to a string literal buried in a function.
 *
 * Why an allowlist and not "whatever the token can do": the token is read-only because
 * the owner made it so, but a token's scopes are somebody else's settings page. The
 * server lists 46 tools for a read-scoped token and more for a write-scoped one
 * (`commit_account_change`, `refresh_market_data`, ...). Balancr must be unable to call
 * those even with a token that would allow it. `probe.ts` additionally fails closed when
 * `tools/list` shows a tool without `readOnlyHint: true`.
 *
 * Nothing here touches the network.
 */
import { WealthfolioError } from './types.ts'

/** The only JSON-RPC methods Balancr sends. */
export const ALLOWED_RPC_METHODS = [
  'initialize',
  'notifications/initialized',
  'tools/list',
  'tools/call',
] as const
export type RpcMethod = (typeof ALLOWED_RPC_METHODS)[number]

/** The only tools Balancr calls. All eight are read-only. */
export const ALLOWED_TOOLS = [
  'get_accounts',
  'get_holdings',
  'get_asset',
  'get_asset_allocation',
  'get_asset_taxonomy_assignments',
  'get_cash_balances',
  'get_valuation_history',
  'get_performance',
] as const
export type ToolName = (typeof ALLOWED_TOOLS)[number]

export function isAllowedRpcMethod(value: unknown): value is RpcMethod {
  return typeof value === 'string' && (ALLOWED_RPC_METHODS as readonly string[]).includes(value)
}

export function isAllowedTool(value: unknown): value is ToolName {
  return typeof value === 'string' && (ALLOWED_TOOLS as readonly string[]).includes(value)
}

/**
 * Throws before any request is built. The message names the refused value because a
 * method or tool name is not a secret, and a refusal nobody can read is a refusal
 * somebody removes.
 */
export function assertAllowedRpcMethod(value: unknown): asserts value is RpcMethod {
  if (!isAllowedRpcMethod(value)) {
    throw new WealthfolioError(
      `refused: JSON-RPC method ${JSON.stringify(String(value)).slice(0, 60)} is not on the allowlist`,
      '/mcp',
      'refused',
    )
  }
}

export function assertAllowedTool(value: unknown): asserts value is ToolName {
  if (!isAllowedTool(value)) {
    throw new WealthfolioError(
      `refused: tool ${JSON.stringify(String(value)).slice(0, 60)} is not on the allowlist`,
      '/mcp',
      'refused',
    )
  }
}
