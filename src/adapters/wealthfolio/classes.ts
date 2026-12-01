/**
 * Wealthfolio asset classes for Balancr (#657). Pure: no network, no `fetch`, no I/O.
 *
 * Three rules, read before using anything here:
 *
 * 1. **The mapping is keyed on the `asset_classes` taxonomy `categoryId` only.**
 *    `classForCategory` and `classifyAssignments` look at that one taxonomy and at
 *    nothing else. Lookups are exact-string, with no prefix matching and no guessing for
 *    child IDs such as `COMM_PRECIOUS_GOLD`, which therefore map to no class plus a warning.
 *
 * 2. **`assetSubClass` is always undefined, so beurstaks uses the fund range for every
 *    holding.** Wealthfolio's `instrument_type` taxonomy (STOCK, ETF, BOND, ...) is not read
 *    here, so a share cannot be told apart from a fund. A share's cost basis is therefore
 *    overstated by about 4x. The docs PR carries the user-facing note.
 *
 * 3. **A security assigned `CASH` (for example a money-market fund) becomes `LIQUIDITY`**
 *    and is therefore treated as cash, not as an investment.
 */
import { WealthfolioError, type WealthfolioTaxonomyAssignments } from './types.ts'
import { toCents } from '../portfolio/types.ts'

/** Balancr's asset classes, as the portfolio domain reads them. */
export type AssetClass = 'EQUITY' | 'FIXED_INCOME' | 'REAL_ESTATE' | 'COMMODITY' | 'LIQUIDITY'

export interface ClassResult {
  assetClass: AssetClass | null
  warning: string | null
}

/** One slice of a holding, from `classifyAssignments`. Weights are basis points. */
export interface ClassPart {
  /** The raw `asset_classes` categoryId, or null for the unclassified remainder. */
  categoryId: string | null
  assetClass: AssetClass | null
  weightBasisPoints: number
  warning: string | null
}

export type ClassifyInput = Pick<
  WealthfolioTaxonomyAssignments['assignments'][number],
  'taxonomyId' | 'categoryId' | 'weightBasisPoints'
>

export interface ApportionPart {
  key: string
  weightBasisPoints: number
}

export interface ApportionedCents {
  key: string
  cents: number
}

/**
 * The table. Anything absent from it is unmapped, which includes `ALTERNATIVES` and
 * `DIGITAL_ASSETS` (deliberately absent: no Balancr class), unknown IDs and child IDs.
 * A `Map` keeps `__proto__` and `constructor` from resolving to inherited values.
 */
const CLASS_BY_CATEGORY: ReadonlyMap<string, AssetClass> = new Map<string, AssetClass>([
  ['EQUITY', 'EQUITY'],
  ['FIXED_INCOME', 'FIXED_INCOME'],
  ['REAL_ESTATE', 'REAL_ESTATE'],
  ['COMMODITIES', 'COMMODITY'],
  ['CASH', 'LIQUIDITY'],
])

/** Longest category ID echoed back in a warning. */
const MAX_ECHOED_ID = 60

/** Control characters out, then at most 60 code points. */
function echoableId(categoryId: string): string {
  return Array.from(categoryId.replace(/\p{Cc}/gu, '')).slice(0, MAX_ECHOED_ID).join('')
}

/**
 * Maps one `asset_classes` categoryId to a Balancr class. Unmapped IDs give `null` and a
 * warning that names the raw ID (capped and stripped of control characters). The warning
 * contains nothing but the ID.
 */
export function classForCategory(categoryId: string): ClassResult {
  const assetClass = CLASS_BY_CATEGORY.get(categoryId)
  if (assetClass !== undefined) return { assetClass, warning: null }
  return {
    assetClass: null,
    warning: `Wealthfolio asset class "${echoableId(categoryId)}" has no Balancr class`,
  }
}

const TOTAL_BP = 10_000

/** A `shape` WealthfolioError with the fixed `/mcp` path. Shared with `map.ts`, which has no other use for its own copy. */
export function shapeError(message: string): WealthfolioError {
  return new WealthfolioError(message, '/mcp', 'shape')
}

/**
 * Turns one asset's taxonomy assignments into class parts.
 *
 * - Rows whose `taxonomyId` is not `asset_classes` are ignored.
 * - Zero-weight rows are dropped (their categoryId is not even looked up).
 * - No rows left: one null-class part with warning `unclassified`.
 * - Weights summing to more than 10000 throw a `shape` error.
 * - Weights summing to less than 10000: the remainder becomes a null-class part with a
 *   warning.
 * - Parts are ordered by weight descending, then categoryId ascending.
 */
export function classifyAssignments(assignments: readonly ClassifyInput[]): ClassPart[] {
  const rows = assignments.filter((row) => row.taxonomyId === 'asset_classes' && row.weightBasisPoints !== 0)

  const seen = new Set<string>()
  for (const row of rows) {
    if (!Number.isSafeInteger(row.weightBasisPoints) || row.weightBasisPoints < 0) {
      throw shapeError('taxonomy weight is not a non-negative integer')
    }
    if (seen.has(row.categoryId)) throw shapeError('taxonomy lists the same category twice')
    seen.add(row.categoryId)
  }

  if (rows.length === 0) {
    return [{ categoryId: null, assetClass: null, weightBasisPoints: TOTAL_BP, warning: 'unclassified' }]
  }

  const sum = rows.reduce((total, row) => total + row.weightBasisPoints, 0)
  if (sum > TOTAL_BP) throw shapeError('taxonomy weights exceed the whole')

  const parts: ClassPart[] = rows.map((row) => {
    const { assetClass, warning } = classForCategory(row.categoryId)
    return { categoryId: row.categoryId, assetClass, weightBasisPoints: row.weightBasisPoints, warning }
  })

  if (sum < TOTAL_BP) {
    parts.push({
      categoryId: null,
      assetClass: null,
      weightBasisPoints: TOTAL_BP - sum,
      warning: 'partially classified: part of the holding has no asset class',
    })
  }

  return parts.sort(
    (a, b) =>
      b.weightBasisPoints - a.weightBasisPoints || compareStrings(a.categoryId ?? '', b.categoryId ?? ''),
  )
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Splits an integer amount of cents across parts whose basis points sum to 10000, so the
 * parts add up to the total exactly.
 *
 * Algorithm: take the sign `s` of the total and `a = |total|`. For each part, the exact share
 * is `a * bp / 10000`. Floor each one, then hand the leftover cents one each to the parts
 * with the largest fractional remainders. Ties go to the larger bp, then to the lower key
 * (string compare). Reapply the sign and return the parts in input order.
 *
 * Integer arithmetic. The remainder `a * bp mod 10000` is exact whenever `a * bp` is a safe
 * integer, and `Math.floor(a * bp / 10000)` can round up near an integer boundary, so the
 * floor is `(n - n % 10000) / 10000`. Bound: `a * bp` must be below `Number.MAX_SAFE_INTEGER`.
 * With bp up to 10000 that means |total| <= 900719925474 cents (about 9.0e9 base-currency
 * units). Larger totals throw. That is far beyond any real portfolio value.
 *
 * Throws on a non-integer or unsafe total, on duplicate or non-integer keys, on bp not
 * summing to 10000, and on empty parts with a non-zero total. The final sum check cannot
 * fire unless the algorithm is wrong.
 */
export function apportionCents(totalCents: number, parts: readonly ApportionPart[]): ApportionedCents[] {
  if (!Number.isSafeInteger(totalCents)) throw new RangeError('apportionCents: total must be a safe integer of cents')
  const total = totalCents === 0 ? 0 : totalCents

  const keys = new Set<string>()
  for (const part of parts) {
    if (keys.has(part.key)) throw new RangeError('apportionCents: part keys must be unique')
    keys.add(part.key)
    if (!Number.isSafeInteger(part.weightBasisPoints) || part.weightBasisPoints < 0) {
      throw new RangeError('apportionCents: weights must be non-negative integers')
    }
  }
  const bpSum = parts.reduce((sum, part) => sum + part.weightBasisPoints, 0)
  if (parts.length > 0 && bpSum !== TOTAL_BP) throw new RangeError('apportionCents: weights must sum to 10000')

  if (total === 0) return parts.map((part) => ({ key: part.key, cents: 0 }))
  if (parts.length === 0) throw new RangeError('apportionCents: no parts for a non-zero total')

  const sign = total < 0 ? -1 : 1
  const abs = Math.abs(total)

  const floors: number[] = []
  const remainders: number[] = []
  for (const part of parts) {
    const product = abs * part.weightBasisPoints
    if (!(product < Number.MAX_SAFE_INTEGER)) {
      throw new RangeError('apportionCents: total is too large to apportion exactly')
    }
    const remainder = product % TOTAL_BP
    floors.push((product - remainder) / TOTAL_BP)
    remainders.push(remainder)
  }

  const floorSum = floors.reduce((sum, floor) => sum + floor, 0)
  const leftover = abs - floorSum
  if (!Number.isSafeInteger(leftover) || leftover < 0 || leftover >= parts.length) {
    throw new RangeError('apportionCents: invariant violated')
  }

  const ranking = parts
    .map((_, index) => index)
    .sort(
      (i, j) =>
        remainders[j]! - remainders[i]! ||
        parts[j]!.weightBasisPoints - parts[i]!.weightBasisPoints ||
        compareStrings(parts[i]!.key, parts[j]!.key),
    )
  const bonus = new Array<number>(parts.length).fill(0)
  for (const index of ranking.slice(0, leftover)) bonus[index] = 1

  const result = parts.map((part, index) => {
    const magnitude = floors[index]! + bonus[index]!
    const cents = sign * magnitude
    return { key: part.key, cents: cents === 0 ? 0 : cents }
  })

  const resultSum = result.reduce((sum, part) => sum + part.cents, 0)
  if (resultSum !== total) throw new RangeError('apportionCents: invariant violated')
  return result
}

/**
 * Integer cents of a base-currency amount, rounded exactly as `toCents`. `-0` becomes `0`.
 * Non-finite input throws.
 */
export function toCentsStrict(x: number): number {
  if (!Number.isFinite(x)) throw new RangeError('toCentsStrict: amount must be finite')
  const cents = toCents(x)
  if (!Number.isSafeInteger(cents)) throw new RangeError('toCentsStrict: amount is out of range')
  return cents === 0 ? 0 : cents
}

/** The only place cents become a float: `cents / 100`. `-0` becomes `0`. */
export function centsToAmount(cents: number): number {
  if (!Number.isSafeInteger(cents)) throw new RangeError('centsToAmount: cents must be a safe integer')
  const amount = cents / 100
  return amount === 0 ? 0 : amount
}
