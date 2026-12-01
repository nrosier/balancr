/**
 * Asset-class table and integer cent apportionment (#657). Pure functions: no network, no
 * timers. The fixtures are the synthetic captures in test/fixtures/wealthfolio.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  apportionCents,
  centsToAmount,
  classForCategory,
  classifyAssignments,
  toCentsStrict,
} from '../../src/adapters/wealthfolio/classes.ts'
import { WealthfolioError, taxonomyAssignmentsResultSchema } from '../../src/adapters/wealthfolio/types.ts'

function fixtureAssignments(name: string) {
  const file = `test/fixtures/wealthfolio/mcp-tools-call-get_asset_taxonomy_assignments-${name}.json`
  const raw = JSON.parse(readFileSync(file, 'utf8')) as {
    response: { body: { result: { structuredContent: unknown } } }
  }
  return taxonomyAssignmentsResultSchema.parse(raw.response.body.result.structuredContent).assignments
}

const row = (categoryId: string, weightBasisPoints: number, taxonomyId = 'asset_classes') => ({
  taxonomyId,
  categoryId,
  weightBasisPoints,
})

describe('classForCategory', () => {
  it.each([
    ['EQUITY', 'EQUITY'],
    ['FIXED_INCOME', 'FIXED_INCOME'],
    ['REAL_ESTATE', 'REAL_ESTATE'],
    ['COMMODITIES', 'COMMODITY'],
    ['CASH', 'LIQUIDITY'],
  ])('maps %s to %s with no warning', (id, expected) => {
    expect(classForCategory(id)).toEqual({ assetClass: expected, warning: null })
  })

  it.each(['ALTERNATIVES', 'DIGITAL_ASSETS', 'COMM_PRECIOUS_GOLD', '__proto__', 'constructor', 'toString', 'equity'])(
    'gives null and a warning naming %s',
    (id) => {
      const result = classForCategory(id)
      expect(result.assetClass).toBeNull()
      expect(result.warning).toContain(`"${id}"`)
    },
  )

  it('gives null and a warning for the empty string', () => {
    const result = classForCategory('')
    expect(result.assetClass).toBeNull()
    expect(result.warning).not.toBeNull()
  })

  it('caps the echoed id at 60 characters', () => {
    const result = classForCategory('x'.repeat(200))
    expect(result.assetClass).toBeNull()
    expect(result.warning).toContain(`"${'x'.repeat(60)}"`)
    expect(result.warning).not.toContain('x'.repeat(61))
  })

  it('strips control characters from the echoed id', () => {
    const result = classForCategory('BAD\n\u001b[31mID\u0000')
    expect(result.warning).toContain('"BAD[31mID"')
    // eslint-disable-next-line no-control-regex
    expect(result.warning).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
  })
})

describe('classifyAssignments against the fixtures', () => {
  it('splits the multi-class fixture: EQUITY 6000 and FIXED_INCOME 4000, ignoring the instrument_type row', () => {
    const parts = classifyAssignments(fixtureAssignments('multi-class'))
    expect(parts).toEqual([
      { categoryId: 'EQUITY', assetClass: 'EQUITY', weightBasisPoints: 6000, warning: null },
      { categoryId: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', weightBasisPoints: 4000, warning: null },
    ])
  })

  it('maps the equity fixture (EQUITY 10000)', () => {
    expect(classifyAssignments(fixtureAssignments('equity'))).toEqual([
      { categoryId: 'EQUITY', assetClass: 'EQUITY', weightBasisPoints: 10_000, warning: null },
    ])
  })

  it('maps the fixed_income fixture (FIXED_INCOME 10000)', () => {
    expect(classifyAssignments(fixtureAssignments('fixed_income'))).toEqual([
      { categoryId: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', weightBasisPoints: 10_000, warning: null },
    ])
  })

  it('maps the commodities fixture (COMMODITIES 10000) to COMMODITY', () => {
    expect(classifyAssignments(fixtureAssignments('commodities'))).toEqual([
      { categoryId: 'COMMODITIES', assetClass: 'COMMODITY', weightBasisPoints: 10_000, warning: null },
    ])
  })

  it('gives null plus a warning for the alternatives fixture (ALTERNATIVES 10000)', () => {
    const parts = classifyAssignments(fixtureAssignments('alternatives'))
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ categoryId: 'ALTERNATIVES', assetClass: null, weightBasisPoints: 10_000 })
    expect(parts[0]!.warning).toContain('"ALTERNATIVES"')
  })

  it('gives null plus a warning for the digital_assets fixture (DIGITAL_ASSETS 10000)', () => {
    const parts = classifyAssignments(fixtureAssignments('digital_assets'))
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ categoryId: 'DIGITAL_ASSETS', assetClass: null, weightBasisPoints: 10_000 })
    expect(parts[0]!.warning).toContain('"DIGITAL_ASSETS"')
  })

  it('gives one unclassified part for the unclassified fixture (no assignments)', () => {
    expect(classifyAssignments(fixtureAssignments('unclassified'))).toEqual([
      { categoryId: null, assetClass: null, weightBasisPoints: 10_000, warning: 'unclassified' },
    ])
  })
})

describe('classifyAssignments rules', () => {
  it('treats an empty list as unclassified', () => {
    expect(classifyAssignments([])).toEqual([
      { categoryId: null, assetClass: null, weightBasisPoints: 10_000, warning: 'unclassified' },
    ])
  })

  it('ignores rows of other taxonomies, even when they are the only rows', () => {
    expect(classifyAssignments([row('STOCK_COMMON', 10_000, 'instrument_type')])).toEqual([
      { categoryId: null, assetClass: null, weightBasisPoints: 10_000, warning: 'unclassified' },
    ])
  })

  it('drops zero weights', () => {
    const parts = classifyAssignments([row('EQUITY', 10_000), row('FIXED_INCOME', 0)])
    expect(parts.map((p) => p.categoryId)).toEqual(['EQUITY'])
  })

  it('throws a shape error, without the values, when weights exceed 10000', () => {
    let caught: unknown
    try {
      classifyAssignments([row('EQUITY', 6000), row('FIXED_INCOME', 4001)])
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(WealthfolioError)
    expect((caught as WealthfolioError).kind).toBe('shape')
    expect((caught as Error).message).not.toMatch(/\d{3}/)
    expect((caught as Error).message).not.toContain('EQUITY')
  })

  it('adds a null remainder part with a warning when weights fall short', () => {
    const parts = classifyAssignments([row('EQUITY', 6000), row('FIXED_INCOME', 3000)])
    expect(parts).toHaveLength(3)
    expect(parts.slice(0, 2).map((p) => [p.categoryId, p.weightBasisPoints])).toEqual([
      ['EQUITY', 6000],
      ['FIXED_INCOME', 3000],
    ])
    expect(parts[2]).toMatchObject({ categoryId: null, assetClass: null, weightBasisPoints: 1000 })
    expect(parts[2]!.warning).toEqual(expect.any(String))
  })

  it('orders by weight descending, then categoryId ascending', () => {
    const parts = classifyAssignments([row('REAL_ESTATE', 2500), row('EQUITY', 2500), row('FIXED_INCOME', 5000)])
    expect(parts.map((p) => p.categoryId)).toEqual(['FIXED_INCOME', 'EQUITY', 'REAL_ESTATE'])
  })

  it('names the raw id in the warning for an unknown class and keeps the rest', () => {
    const parts = classifyAssignments([row('EQUITY', 7000), row('MYSTERY', 3000)])
    expect(parts[0]).toMatchObject({ assetClass: 'EQUITY', warning: null })
    expect(parts[1]).toMatchObject({ categoryId: 'MYSTERY', assetClass: null })
    expect(parts[1]!.warning).toContain('"MYSTERY"')
  })
})

describe('apportionCents', () => {
  const sixty40 = [
    { key: 'EQUITY', weightBasisPoints: 6000 },
    { key: 'FIXED_INCOME', weightBasisPoints: 4000 },
  ]

  it('gives the leftover cent to the larger remainder: 10001 at 6000/4000 is 6001 and 4000', () => {
    // exact 6000.6 and 4000.4; floors 6000 and 4000; leftover 1 goes to the .6 remainder.
    expect(apportionCents(10_001, sixty40)).toEqual([
      { key: 'EQUITY', cents: 6001 },
      { key: 'FIXED_INCOME', cents: 4000 },
    ])
  })

  it('mirrors the sign: -10001 at 6000/4000 is -6001 and -4000', () => {
    const result = apportionCents(-10_001, sixty40)
    expect(result).toEqual([
      { key: 'EQUITY', cents: -6001 },
      { key: 'FIXED_INCOME', cents: -4000 },
    ])
  })

  it('breaks equal remainders by larger bp, then lower key', () => {
    // 1 cent over 3333/3333/3334: exact 0.3333, 0.3333, 0.3334. Largest remainder is the 3334 part.
    expect(
      apportionCents(1, [
        { key: 'a', weightBasisPoints: 3333 },
        { key: 'b', weightBasisPoints: 3333 },
        { key: 'c', weightBasisPoints: 3334 },
      ]),
    ).toEqual([
      { key: 'a', cents: 0 },
      { key: 'b', cents: 0 },
      { key: 'c', cents: 1 },
    ])

    // 1 cent over 5000/5000: both remainders are 5000 and bp is equal, so the lower key wins.
    expect(
      apportionCents(1, [
        { key: 'b', weightBasisPoints: 5000 },
        { key: 'a', weightBasisPoints: 5000 },
      ]),
    ).toEqual([
      { key: 'b', cents: 0 },
      { key: 'a', cents: 1 },
    ])

    // 3 cents over 5000/2500/2500 gives 1.5, 0.75, 0.75. Floors 1, 0, 0; leftover 2; the two
    // 0.75 remainders beat 0.5.
    expect(
      apportionCents(3, [
        { key: 'x', weightBasisPoints: 5000 },
        { key: 'y', weightBasisPoints: 2500 },
        { key: 'z', weightBasisPoints: 2500 },
      ]),
    ).toEqual([
      { key: 'x', cents: 1 },
      { key: 'y', cents: 1 },
      { key: 'z', cents: 1 },
    ])

    // Equal remainders, different bp: 5 cents at 3000/7000 gives 1.5 and 3.5. Floors 1 and 3,
    // leftover 1, both remainders 5000, so the larger bp (7000) takes the cent.
    expect(
      apportionCents(5, [
        { key: 'a', weightBasisPoints: 3000 },
        { key: 'b', weightBasisPoints: 7000 },
      ]),
    ).toEqual([
      { key: 'a', cents: 1 },
      { key: 'b', cents: 4 },
    ])
  })

  it('returns zeros for a zero total, with no -0', () => {
    const result = apportionCents(0, sixty40)
    expect(result.map((p) => p.cents)).toEqual([0, 0])
    for (const part of result) expect(Object.is(part.cents, 0)).toBe(true)
  })

  it('normalises -0 in, and never returns -0 out', () => {
    for (const part of apportionCents(-0, sixty40)) expect(Object.is(part.cents, 0)).toBe(true)
    // -1 cent at 6000/4000: the sole cent goes to the .6 part, the other part is exactly zero.
    const result = apportionCents(-1, sixty40)
    expect(result).toEqual([
      { key: 'EQUITY', cents: -1 },
      { key: 'FIXED_INCOME', cents: 0 },
    ])
    expect(Object.is(result[1]!.cents, 0)).toBe(true)
  })

  it('throws for empty parts with a non-zero total, and returns [] for a zero total', () => {
    expect(() => apportionCents(100, [])).toThrow()
    expect(apportionCents(0, [])).toEqual([])
  })

  it('throws for a fractional or non-finite total', () => {
    expect(() => apportionCents(1.5, sixty40)).toThrow()
    expect(() => apportionCents(Number.NaN, sixty40)).toThrow()
    expect(() => apportionCents(Number.POSITIVE_INFINITY, sixty40)).toThrow()
  })

  it('throws instead of losing precision for a total beyond the safe bound', () => {
    expect(() => apportionCents(1_000_000_000_000, [{ key: 'only', weightBasisPoints: 10_000 }])).toThrow(/too large/)
    // Just inside the bound still works exactly.
    expect(apportionCents(900_719_925_474, [{ key: 'only', weightBasisPoints: 10_000 }])).toEqual([
      { key: 'only', cents: 900_719_925_474 },
    ])
  })

  it('throws when weights do not sum to 10000 or keys repeat', () => {
    expect(() => apportionCents(100, [{ key: 'a', weightBasisPoints: 9999 }])).toThrow()
    expect(() =>
      apportionCents(100, [
        { key: 'a', weightBasisPoints: 5000 },
        { key: 'a', weightBasisPoints: 5000 },
      ]),
    ).toThrow()
  })

  it('sums exactly and stays within one cent of the exact share (200 seeded cases)', () => {
    // mulberry32: a small seeded PRNG, so a failure reproduces.
    let state = 0x657a11
    const next = (): number => {
      state = (state + 0x6d2b79f5) | 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }

    for (let run = 0; run < 200; run += 1) {
      const magnitude = Math.floor(next() * 10 ** (1 + Math.floor(next() * 10)))
      const total = next() < 0.5 && magnitude !== 0 ? -magnitude : magnitude
      const count = 1 + Math.floor(next() * 8)

      // Random cut points on 0..10000 give weights that sum to exactly 10000.
      const cuts = Array.from({ length: count - 1 }, () => Math.floor(next() * 10_001)).sort((a, b) => a - b)
      const edges = [0, ...cuts, 10_000]
      const parts = edges.slice(1).map((edge, index) => ({
        key: `k${index}`,
        weightBasisPoints: edge - edges[index]!,
      }))

      const result = apportionCents(total, parts)
      expect(result.map((p) => p.key)).toEqual(parts.map((p) => p.key))
      expect(result.reduce((sum, p) => sum + p.cents, 0)).toBe(total)
      result.forEach((part, index) => {
        const exact = (total * parts[index]!.weightBasisPoints) / 10_000
        expect(Math.abs(part.cents - exact)).toBeLessThan(1)
        expect(Number.isInteger(part.cents)).toBe(true)
        expect(Object.is(part.cents, -0)).toBe(false)
      })
    }
  })
})

describe('toCentsStrict', () => {
  it('rounds like toCents', () => {
    expect(toCentsStrict(12.34)).toBe(1234)
    expect(toCentsStrict(0.005)).toBe(1)
    expect(toCentsStrict(-12.345)).toBe(-1234)
    expect(toCentsStrict(1.005)).toBe(100)
  })

  it('normalises -0 to 0', () => {
    expect(Object.is(toCentsStrict(-0), 0)).toBe(true)
    expect(Object.is(toCentsStrict(-0.001), 0)).toBe(true)
  })

  it('throws on non-finite input', () => {
    expect(() => toCentsStrict(Number.NaN)).toThrow()
    expect(() => toCentsStrict(Number.POSITIVE_INFINITY)).toThrow()
    expect(() => toCentsStrict(Number.NEGATIVE_INFINITY)).toThrow()
  })
})

describe('centsToAmount', () => {
  it('divides by 100', () => {
    expect(centsToAmount(1234)).toBe(12.34)
    expect(centsToAmount(-5)).toBe(-0.05)
  })

  it('emits no value with more than two decimals', () => {
    for (const cents of [1, 7, 29, 99, 101, 1234, 99_999, 123_456_789, -1, -333]) {
      const text = String(centsToAmount(cents))
      expect(text.split('.')[1]?.length ?? 0).toBeLessThanOrEqual(2)
    }
  })

  it('never returns -0', () => {
    expect(Object.is(centsToAmount(-0), 0)).toBe(true)
  })
})
