/**
 * One Wealthfolio account as two `account_map` rows (#657, PR #910 fix round).
 *
 * A Wealthfolio account holds positions and cash, and the two count differently: the
 * positions are invested, the cash is liquid (on-budget, decision D1; negative cash is
 * negative liquid and counts as debt, D3). So each account becomes `<accountId>#holdings`
 * (kind `investment`) and `<accountId>#cash` (kind `cash`).
 *
 * Wealthfolio only. Ghostfolio rows keep one row per account with their own classifier;
 * nothing here is called for them.
 *
 * The cash part is the base-currency figure, never the account-currency `balance`: a
 * USD account's balance added to a EUR total would be a currency error. The holdings
 * part is value minus cash in whole cents, so the two parts sum to the account value
 * exactly, with no second rounding to disagree with it.
 */
import { toCents, type PortfolioAccounts } from '../../adapters/portfolio/types.ts'
import type { AccountKind } from '../../db/schema.ts'

export type AccountPart = 'holdings' | 'cash'

export const ACCOUNT_PARTS: readonly AccountPart[] = ['holdings', 'cash']

const SEPARATOR = '#'

/** The `account_map.external_id` of one part of a Wealthfolio account. */
export function partExternalId(accountId: string, part: AccountPart): string {
  return `${accountId}${SEPARATOR}${part}`
}

/**
 * The account id and part of a part row's external id, or null for anything else.
 *
 * Splits on the LAST separator, so an account id that itself contains `#` still parses.
 * A bare account id, an empty account id, or an unknown suffix is null.
 */
export function parsePartExternalId(
  externalId: string,
): { accountId: string; part: AccountPart } | null {
  const at = externalId.lastIndexOf(SEPARATOR)
  if (at <= 0) return null
  const part = externalId.slice(at + 1)
  if (part !== 'holdings' && part !== 'cash') return null
  return { accountId: externalId.slice(0, at), part }
}

/** The kind a new part row is inserted with. */
export function partKind(part: AccountPart): AccountKind {
  return part === 'holdings' ? 'investment' : 'cash'
}

export interface WealthfolioPartValue {
  externalId: string
  accountId: string
  part: AccountPart
  valueCents: number
  /** Wealthfolio's adapter already drops inactive and archived accounts, so never true. */
  excluded: false
}

/**
 * Both parts of each account, holdings first.
 *
 * Throws when an account has no base-currency value or cash: falling back to the
 * account-currency `balance` would put a foreign-currency figure into a base total.
 */
export function toWealthfolioPartValues(accounts: PortfolioAccounts): WealthfolioPartValue[] {
  return accounts.accounts.flatMap((account) => {
    const value = account.valueInBaseCurrency
    const cash = account.balanceInBaseCurrency
    if (value === null || value === undefined) {
      throw new Error('a Wealthfolio account has no valueInBaseCurrency')
    }
    if (cash === null || cash === undefined) {
      throw new Error('a Wealthfolio account has no balanceInBaseCurrency')
    }
    const valueCents = toCents(value)
    const liquidCents = toCents(cash)
    const investedCents = valueCents - liquidCents
    return [
      {
        externalId: partExternalId(account.id, 'holdings'),
        accountId: account.id,
        part: 'holdings' as const,
        valueCents: investedCents,
        excluded: false as const,
      },
      {
        externalId: partExternalId(account.id, 'cash'),
        accountId: account.id,
        part: 'cash' as const,
        valueCents: liquidCents,
        excluded: false as const,
      },
    ]
  })
}
