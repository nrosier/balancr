/**
 * One Wealthfolio account is two `account_map` rows (#657, PR #910 fix round).
 *
 * The holdings part counts as invested and the cash part as liquid. Cash is the
 * base-currency figure, never the account-currency `balance`, and invested is value
 * minus cash in whole cents, so the two parts always sum to the account value exactly.
 * Figures are the synthetic accounts A and B from `test/fixtures/wealthfolio/README.md`.
 */
import { describe, expect, it } from 'vitest'
import type { PortfolioAccounts } from '../../src/adapters/portfolio/types.ts'
import {
  parsePartExternalId,
  partExternalId,
  partKind,
  toWealthfolioPartValues,
} from '../../src/domain/portfolio/parts.ts'

type Account = PortfolioAccounts['accounts'][number]

const accountA: Account = {
  id: 'acct-a',
  name: 'Account A',
  currency: 'EUR',
  balance: 6275.75,
  balanceInBaseCurrency: 6275.75,
  valueInBaseCurrency: 13521.39,
}

const accountB: Account = {
  id: 'acct-b',
  name: 'Account B',
  currency: 'USD',
  balance: -1089.58,
  balanceInBaseCurrency: -991.52,
  valueInBaseCurrency: 245.06,
}

const byPart = (accounts: Account[]) =>
  Object.fromEntries(toWealthfolioPartValues({ accounts }).map((row) => [row.externalId, row.valueCents]))

describe('toWealthfolioPartValues', () => {
  it('splits account A into holdings and base cash that sum to its value', () => {
    expect(toWealthfolioPartValues({ accounts: [accountA] })).toEqual([
      { externalId: 'acct-a#holdings', accountId: 'acct-a', part: 'holdings', valueCents: 724_564, excluded: false },
      { externalId: 'acct-a#cash', accountId: 'acct-a', part: 'cash', valueCents: 627_575, excluded: false },
    ])
    const parts = byPart([accountA])
    expect((parts['acct-a#holdings'] ?? 0) + (parts['acct-a#cash'] ?? 0)).toBe(1_352_139)
  })

  it('uses the base-currency cash for a non-base account, never its own-currency balance', () => {
    const parts = byPart([accountB])
    expect(parts['acct-b#cash']).toBe(-99_152)
    expect(parts['acct-b#holdings']).toBe(123_658)
    expect(parts['acct-b#holdings']).not.toBe(133_464)
    expect((parts['acct-b#holdings'] ?? 0) + (parts['acct-b#cash'] ?? 0)).toBe(24_506)
  })

  it.each([
    ['balanceInBaseCurrency', { balanceInBaseCurrency: undefined }],
    ['balanceInBaseCurrency', { balanceInBaseCurrency: null }],
    ['valueInBaseCurrency', { valueInBaseCurrency: undefined }],
    ['valueInBaseCurrency', { valueInBaseCurrency: null }],
  ] as const)('throws when %s is missing', (field, patch) => {
    expect(() => toWealthfolioPartValues({ accounts: [{ ...accountB, ...patch }] })).toThrow(field)
  })

  it.each([
    [0.1 + 0.2, 0.1],
    [0.3, 0.3],
    [0.29, 0.145],
    [1.005, 0.005],
    [-0.01, -0.02],
    [123456.785, 0.015],
    [0, -1234.565],
    [99999999.99, 0.01],
  ])('keeps value %s with cash %s exact to the cent', (value, cash) => {
    const parts = toWealthfolioPartValues({
      accounts: [{ ...accountA, valueInBaseCurrency: value, balanceInBaseCurrency: cash }],
    })
    const sum = parts.reduce((total, row) => total + row.valueCents, 0)
    expect(sum).toBe(Math.round(value * 100))
    for (const row of parts) expect(Number.isInteger(row.valueCents)).toBe(true)
  })
})

describe('part external ids', () => {
  it('round-trips both parts, splitting on the last #', () => {
    expect(partExternalId('acct-a', 'holdings')).toBe('acct-a#holdings')
    expect(parsePartExternalId('acct-a#cash')).toEqual({ accountId: 'acct-a', part: 'cash' })
    expect(parsePartExternalId('we#ird#holdings')).toEqual({ accountId: 'we#ird', part: 'holdings' })
  })

  it('parses a bare id or an unknown suffix to null', () => {
    expect(parsePartExternalId('acct-a')).toBeNull()
    expect(parsePartExternalId('acct-a#other')).toBeNull()
    expect(parsePartExternalId('#cash')).toBeNull()
  })

  it('maps holdings to investment and cash to cash', () => {
    expect(partKind('holdings')).toBe('investment')
    expect(partKind('cash')).toBe('cash')
  })
})
