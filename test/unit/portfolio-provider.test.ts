/**
 * The PortfolioProvider extraction (#657, PR-1) is a pure refactor. Three things keep
 * it one:
 *
 *  - the Balancr-owned shapes equal what Ghostfolio's schemas infer (a type-level pin,
 *    so `tsc -b` is the assertion),
 *  - nothing outside the Ghostfolio adapter reaches into it, so the next tracker is
 *    one more branch in `portfolioProvider()` and not one more branch per call site,
 *  - the provider forwards at call time, so a `vi.mock` of the adapter still works.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import {
  portfolioDetailsSchema,
  type accountsSchema,
  type performanceSchema,
} from '../../src/adapters/ghostfolio/types.ts'
import { GhostfolioError } from '../../src/adapters/ghostfolio/client.ts'
import { ghostfolioProvider } from '../../src/adapters/ghostfolio/provider.ts'
import { isPortfolioSource, portfolioProvider } from '../../src/adapters/portfolio/provider.ts'
import {
  PortfolioError,
  toBp,
  toCents,
  type PortfolioAccounts,
  type PortfolioDetails,
  type PortfolioPerformance,
} from '../../src/adapters/portfolio/types.ts'
import { createTestDb } from '../../src/db/index.ts'

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/**
 * Mutual assignability: each side is usable wherever the other is expected.
 *
 * `Equal` is the strict pin and is deliberately fragile: it also trips on cosmetic
 * differences (an intersection vs. a flattened object, optionality spelled differently).
 * If a zod bump trips `Equal` but `Mutual` still passes, the shapes still agree for every
 * caller: adjust the Balancr interface in `portfolio/types.ts` to match the new
 * inference. Do not delete the pin. If `Mutual` trips too, the shapes really diverged.
 */
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

type DetailsInferred = z.infer<typeof portfolioDetailsSchema>
type PerformanceInferred = z.infer<typeof performanceSchema>
type AccountsInferred = z.infer<typeof accountsSchema>

// Compile-time only, one constant per schema so a `tsc -b` failure names the schema.
const detailsEqual: Equal<PortfolioDetails, DetailsInferred> = true
const performanceEqual: Equal<PortfolioPerformance, PerformanceInferred> = true
const accountsEqual: Equal<PortfolioAccounts, AccountsInferred> = true
const detailsMutual: Mutual<PortfolioDetails, DetailsInferred> = true
const performanceMutual: Mutual<PortfolioPerformance, PerformanceInferred> = true
const accountsMutual: Mutual<PortfolioAccounts, AccountsInferred> = true

const SOURCE_FILE = /\.(?:ts|tsx|mts|js|mjs)$/

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : walk(path)
    return SOURCE_FILE.test(name) ? [path] : []
  })

/**
 * Every module specifier in a file, multi-line statements included: static
 * `import`/`export ... from`, side-effect `import 'x'` and `import('x')`. The clause
 * between the keyword and `from` may not contain a quote, `;` or `(`, so one statement
 * cannot swallow the next.
 */
const specifiers = (text: string): string[] => {
  const patterns = [
    /\b(?:import|export)\b[^'";(]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  return patterns.flatMap((re) => [...text.matchAll(re)].map((m) => m[1] as string))
}

const ADAPTER_DIR = 'src/adapters/ghostfolio'
const insideAdapter = (path: string): boolean =>
  path === ADAPTER_DIR || path.startsWith(`${ADAPTER_DIR}/`)

/** Repo-relative target of a relative specifier, or null when it is not a path. */
const resolveSpecifier = (file: string, spec: string): string | null =>
  spec.startsWith('.')
    ? relative(process.cwd(), resolve(dirname(resolve(file)), spec)).split('\\').join('/')
    : null

/**
 * The specifiers in `text` (as if it were `file`) that reach into the Ghostfolio adapter
 * from somewhere that may not. Returns the resolved targets.
 */
const ghostfolioReaches = (file: string, text: string): string[] =>
  specifiers(text).flatMap((spec) => {
    const target = resolveSpecifier(file, spec)
    // A non-relative specifier cannot be resolved here; still refuse one that names the dir.
    if (target === null) return /adapters\/ghostfolio(?:\/|$)/.test(spec) ? [spec] : []
    if (!insideAdapter(target)) return []
    if (insideAdapter(file)) return []
    if (file.startsWith('scripts/fake-backend/')) return []
    if (file.startsWith('test/')) return []
    // The one allowed importer of the Ghostfolio provider: the neutral boundary's branch.
    if (file === 'src/adapters/portfolio/provider.ts' && target === `${ADAPTER_DIR}/provider.ts`) return []
    // settings.ts may reach only client.ts and types.ts; the names are pinned in the
    // settings.ts test below.
    if (
      file === 'src/server/routes/settings.ts' &&
      (target === `${ADAPTER_DIR}/client.ts` || target === `${ADAPTER_DIR}/types.ts`)
    ) {
      return []
    }
    return [target]
  })

describe('adapters/ghostfolio import boundary', () => {
  it('is imported only by the adapter itself, the neutral provider, the fake backend and the settings route', () => {
    const offenders = [...walk('src'), ...walk('scripts'), ...walk('web/src')].flatMap((file) =>
      ghostfolioReaches(file, readFileSync(file, 'utf8')).map((target) => `${file} -> ${target}`),
    )
    expect(offenders).toEqual([])
  })

  it('the scanner flags what it is meant to flag (self-check)', () => {
    const from = 'src/adapters/actual/x.ts'
    const flagged = (file: string, text: string): boolean => ghostfolioReaches(file, text).length > 0

    expect(flagged(from, "import x from '../ghostfolio/client.ts'")).toBe(true)
    expect(flagged(from, "import type { X } from '../ghostfolio/types.ts'")).toBe(true)
    expect(flagged(from, "import {\n  a,\n  b,\n} from '../ghostfolio/client.ts'")).toBe(true)
    expect(flagged(from, "export * from '../ghostfolio/client.ts'")).toBe(true)
    expect(flagged(from, "export {\n  a,\n} from '../ghostfolio/client.ts'")).toBe(true)
    expect(flagged(from, "const m = await import('../ghostfolio/client.ts')")).toBe(true)
    expect(flagged(from, "import '../ghostfolio/client.ts'")).toBe(true)
    // No trailing slash, and a directory import, are caught by resolution.
    expect(flagged(from, "import x from '../ghostfolio'")).toBe(true)
    expect(flagged('src/domain/x.ts', "import x from '../adapters/ghostfolio'")).toBe(true)
    // Other extensions are scanned and a preceding statement does not hide the offender.
    expect(flagged(from, "import a from './a.ts'\nimport x from '../ghostfolio/client.mts'")).toBe(true)
    expect(flagged(from, "import('../ghostfolio/client.ts')\nimport y from './y.ts'")).toBe(true)
    expect(['a.mts', 'a.js', 'a.mjs', 'a.ts', 'a.tsx'].every((f) => SOURCE_FILE.test(f))).toBe(true)

    // Allowances are exact.
    expect(flagged(from, "import x from '../portfolio/types.ts'")).toBe(false)
    expect(flagged('src/adapters/ghostfolio/provider.ts', "import * as c from './client.ts'")).toBe(false)
    expect(flagged('test/unit/x.test.ts', "import x from '../../src/adapters/ghostfolio/client.ts'")).toBe(false)
    expect(flagged('scripts/fake-backend/x.ts', "import x from '../../src/adapters/ghostfolio/types.ts'")).toBe(false)
    expect(flagged('src/adapters/portfolio/provider.ts', "import { g } from '../ghostfolio/provider.ts'")).toBe(false)
    expect(flagged('src/adapters/portfolio/provider.ts', "import { g } from '../ghostfolio/client.ts'")).toBe(true)
    expect(flagged('src/adapters/portfolio/types.ts', "import { g } from '../ghostfolio/provider.ts'")).toBe(true)
    expect(flagged('src/server/routes/settings.ts', "import { a } from '../../adapters/ghostfolio/probe.ts'")).toBe(true)
    expect(flagged('src/server/routes/other.ts', "import { a } from '../../adapters/ghostfolio/types.ts'")).toBe(true)
  })

  it('lets only settings.ts import it from the server, and only for the two Ghostfolio-specific names', () => {
    const settings = readFileSync('src/server/routes/settings.ts', 'utf8')
    // Whole statements, so multi-line and `import type` forms count.
    const statements = [
      ...settings.matchAll(/\bimport\b[^'";(]*?\bfrom\s*['"]([^'"]*adapters\/ghostfolio[^'"]*)['"]/g),
    ]
    const names = statements.flatMap((m) =>
      (/\{([^}]*)\}/.exec(m[0])?.[1] ?? '')
        .split(',')
        .map((n) => n.trim().replace(/^type\s+/, ''))
        .filter(Boolean),
    )
    expect(names.sort()).toEqual(['authSchema', 'resetGhostfolioToken'])
    // Named imports only: no default or namespace import smuggles in more.
    expect(statements.every((m) => /\{[^}]*\}/.test(m[0]) && !/\*\s*as\b/.test(m[0]))).toBe(true)
    expect(statements.map((m) => m[1]).sort()).toEqual([
      '../../adapters/ghostfolio/client.ts',
      '../../adapters/ghostfolio/types.ts',
    ])
  })
})

const WEALTHFOLIO_DIR = 'src/adapters/wealthfolio'
const insideWealthfolio = (path: string): boolean =>
  path === WEALTHFOLIO_DIR || path.startsWith(`${WEALTHFOLIO_DIR}/`)

/**
 * The specifiers in `text` (as if it were `file`) that reach into the Wealthfolio adapter
 * from somewhere that may not. Allowed: the adapter itself, the fake backend, tests, and
 * exactly one importer from outside, `portfolio/provider.ts` into `wealthfolio/provider.ts`
 * (the neutral selector's Wealthfolio branch), mirroring Ghostfolio's exemption.
 */
const wealthfolioReaches = (file: string, text: string): string[] =>
  specifiers(text).flatMap((spec) => {
    const target = resolveSpecifier(file, spec)
    if (target === null) return /adapters\/wealthfolio(?:\/|$)/.test(spec) ? [spec] : []
    if (!insideWealthfolio(target)) return []
    if (insideWealthfolio(file)) return []
    if (file.startsWith('scripts/fake-backend/')) return []
    if (file.startsWith('test/')) return []
    // The one allowed importer from outside: the neutral boundary's Wealthfolio branch (#657, PR-5a).
    if (file === 'src/adapters/portfolio/provider.ts' && target === `${WEALTHFOLIO_DIR}/provider.ts`) return []
    return [target]
  })

/** What the Wealthfolio adapter itself imports that is outside its own directory. */
const wealthfolioImportsOut = (file: string, text: string): string[] =>
  specifiers(text).flatMap((spec) => {
    const target = resolveSpecifier(file, spec)
    if (target === null || insideWealthfolio(target)) return []
    return /adapters\/ghostfolio(?:\/|$)/.test(target) ? [target] : []
  })

describe('adapters/wealthfolio import boundary', () => {
  it('is imported only by the adapter itself, the fake backend, tests, and portfolio/provider.ts into wealthfolio/provider.ts', () => {
    const offenders = [...walk('src'), ...walk('scripts'), ...walk('web/src')].flatMap((file) =>
      wealthfolioReaches(file, readFileSync(file, 'utf8')).map((target) => `${file} -> ${target}`),
    )
    expect(offenders).toEqual([])
  })

  it('does not import the Ghostfolio adapter, and Ghostfolio does not import it', () => {
    const own = walk(WEALTHFOLIO_DIR).flatMap((file) =>
      wealthfolioImportsOut(file, readFileSync(file, 'utf8')).map((target) => `${file} -> ${target}`),
    )
    expect(own).toEqual([])
    const reverse = walk(ADAPTER_DIR).flatMap((file) =>
      specifiers(readFileSync(file, 'utf8'))
        .filter((spec) => /wealthfolio/.test(spec))
        .map((spec) => `${file} -> ${spec}`),
    )
    expect(reverse).toEqual([])
  })

  it('the scanner flags what it is meant to flag (self-check)', () => {
    const from = 'src/adapters/actual/x.ts'
    const flagged = (file: string, text: string): boolean => wealthfolioReaches(file, text).length > 0

    expect(flagged(from, "import x from '../wealthfolio/client.ts'")).toBe(true)
    expect(flagged(from, "import type { X } from '../wealthfolio/types.ts'")).toBe(true)
    expect(flagged(from, "import {\n  a,\n} from '../wealthfolio/client.ts'")).toBe(true)
    expect(flagged(from, "export * from '../wealthfolio/client.ts'")).toBe(true)
    expect(flagged(from, "const m = await import('../wealthfolio/client.ts')")).toBe(true)
    expect(flagged(from, "import '../wealthfolio/probe.ts'")).toBe(true)
    expect(flagged(from, "import x from '../wealthfolio'")).toBe(true)
    expect(flagged('src/domain/x.ts', "import x from '../adapters/wealthfolio'")).toBe(true)
    expect(flagged('src/adapters/portfolio/provider.ts', "import x from '../wealthfolio/client.ts'")).toBe(true)
    expect(flagged('src/server/routes/settings.ts', "import x from '../../adapters/wealthfolio/client.ts'")).toBe(true)
    expect(flagged('web/src/x.ts', "import x from '../../src/adapters/wealthfolio/types.ts'")).toBe(true)

    expect(flagged(from, "import x from '../portfolio/types.ts'")).toBe(false)
    expect(flagged('src/adapters/portfolio/provider.ts', "import { w } from '../wealthfolio/provider.ts'")).toBe(false)
    expect(flagged('src/adapters/portfolio/types.ts', "import { w } from '../wealthfolio/provider.ts'")).toBe(true)
    expect(flagged('src/adapters/wealthfolio/probe.ts', "import * as c from './client.ts'")).toBe(false)
    expect(flagged('src/adapters/wealthfolio/probe.ts', "import { P } from '../portfolio/types.ts'")).toBe(false)
    expect(flagged('test/unit/x.test.ts', "import x from '../../src/adapters/wealthfolio/client.ts'")).toBe(false)
    expect(flagged('scripts/fake-backend/x.ts', "import x from '../../src/adapters/wealthfolio/types.ts'")).toBe(false)
    expect(
      wealthfolioImportsOut('src/adapters/wealthfolio/x.ts', "import { c } from '../ghostfolio/client.ts'"),
    ).toEqual(['src/adapters/ghostfolio/client.ts'])
  })
})

describe('portfolioProvider', () => {
  it('returns the Ghostfolio provider unconditionally', () => {
    const { db } = createTestDb()
    const provider = portfolioProvider(db, 'any-tenant')
    expect(provider).not.toBeNull()
    expect(provider.source).toBe('ghostfolio')
  })

  it('is the Ghostfolio provider object itself, not a copy', () => {
    const { db } = createTestDb()
    expect(portfolioProvider(db, 't')).toBe(ghostfolioProvider)
  })

  it('knows ghostfolio as a source and nothing else', () => {
    expect(isPortfolioSource('ghostfolio')).toBe(true)
    expect(isPortfolioSource('actual')).toBe(false)
    expect(isPortfolioSource(undefined)).toBe(false)
  })

  it('makes GhostfolioError a PortfolioError, so the probe classifies it the same way', () => {
    const error = new GhostfolioError('boom', '/x', 502)
    expect(error).toBeInstanceOf(PortfolioError)
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('GhostfolioError')
    expect(error.path).toBe('/x')
    expect(error.status).toBe(502)
  })

  it('forwards at call time, so a mocked adapter is the one that answers', async () => {
    vi.resetModules()
    vi.doMock('../../src/adapters/ghostfolio/client.ts', () => ({
      fetchAccounts: () => Promise.resolve({ accounts: [] }),
    }))
    try {
      const { portfolioProvider: fresh } = await import('../../src/adapters/portfolio/provider.ts')
      const { db } = createTestDb()
      await expect(fresh(db, 't').fetchAccounts(db, 't')).resolves.toEqual({ accounts: [] })
    } finally {
      vi.doUnmock('../../src/adapters/ghostfolio/client.ts')
      vi.resetModules()
    }
  })
})

describe('portfolioProvider argument forwarding', () => {
  it('hands every member exactly the arguments it received, in order', async () => {
    vi.resetModules()
    const calls = {
      fetchPortfolioDetails: vi.fn((..._args: unknown[]) => Promise.resolve('details')),
      fetchPortfolioPerformance: vi.fn((..._args: unknown[]) => Promise.resolve('performance')),
      fetchAccounts: vi.fn((..._args: unknown[]) => Promise.resolve('accounts')),
      probeGhostfolio: vi.fn((..._args: unknown[]) => Promise.resolve('report')),
      describeProbeFailure: vi.fn((..._args: unknown[]) => 'failure'),
    }
    vi.doMock('../../src/adapters/ghostfolio/client.ts', () => ({
      fetchPortfolioDetails: calls.fetchPortfolioDetails,
      fetchPortfolioPerformance: calls.fetchPortfolioPerformance,
      fetchAccounts: calls.fetchAccounts,
    }))
    vi.doMock('../../src/adapters/ghostfolio/probe.ts', () => ({
      probeGhostfolio: calls.probeGhostfolio,
      describeProbeFailure: calls.describeProbeFailure,
    }))
    try {
      const { portfolioProvider: fresh } = await import('../../src/adapters/portfolio/provider.ts')
      const { db } = createTestDb()
      const provider = fresh(db, 'ignored')
      const report = { marker: 'report-arg' } as never

      await expect(provider.fetchPortfolioDetails(db, 'tenant-x')).resolves.toBe('details')
      await expect(provider.fetchPortfolioPerformance(db, 'tenant-x', 'max', 'acc-1')).resolves.toBe('performance')
      await expect(provider.fetchAccounts(db, 'tenant-x')).resolves.toBe('accounts')
      await expect(provider.probe(db, 'tenant-x')).resolves.toBe('report')
      expect(provider.describeProbeFailure(report)).toBe('failure')

      const expectedArgs: [keyof typeof calls, unknown[]][] = [
        ['fetchPortfolioDetails', [db, 'tenant-x']],
        ['fetchPortfolioPerformance', [db, 'tenant-x', 'max', 'acc-1']],
        ['fetchAccounts', [db, 'tenant-x']],
        ['probeGhostfolio', [db, 'tenant-x']],
        ['describeProbeFailure', [report]],
      ]
      for (const [name, args] of expectedArgs) {
        const received = calls[name].mock.calls
        expect(received, name).toHaveLength(1)
        const first = received[0] as unknown[]
        // Same length and same references: a dropped or swapped argument fails here.
        expect(first, name).toHaveLength(args.length)
        args.forEach((arg, i) => expect(first[i], `${name} arg ${i}`).toBe(arg))
      }
    } finally {
      vi.doUnmock('../../src/adapters/ghostfolio/client.ts')
      vi.doUnmock('../../src/adapters/ghostfolio/probe.ts')
      vi.resetModules()
    }
  })
})

describe('toCents and toBp rounding', () => {
  it('rounds to the nearest cent, not down', () => {
    // Fails under Math.trunc and Math.floor: 1299.999999 -> 1299.
    expect(toCents(12.99999999)).toBe(1300)
    // 0.29 * 100 is 28.999999999999996: trunc and floor give 28.
    expect(toCents(0.29)).toBe(29)
    // 1.15 * 100 is 114.99999999999999: trunc and floor give 114.
    expect(toCents(1.15)).toBe(115)
  })

  it('rounds to the nearest basis point, not down', () => {
    // 0.0057 * 10_000 is exactly 57 in IEEE doubles, so this pins the plain case and
    // survives trunc and floor; it guards the scale factor, not the rounding mode.
    expect(toBp(0.0057)).toBe(57)
    // 0.00019 * 10_000 is 1.9: trunc and floor give 1.
    expect(toBp(0.00019)).toBe(2)
    // -1.4999999999999998: round gives -1, floor gives -2 (trunc also gives -1).
    expect(toBp(-0.00015)).toBe(-1)
  })
})

describe('normalized shapes versus the Ghostfolio-inferred ones', () => {
  it('pins each schema separately (checked by tsc), Equal and Mutual', () => {
    expect([
      detailsEqual,
      performanceEqual,
      accountsEqual,
      detailsMutual,
      performanceMutual,
      accountsMutual,
    ]).toEqual([true, true, true, true, true, true])
  })

  it('accepts a parsed Ghostfolio portfolio-details payload where a PortfolioDetails is expected', () => {
    const parsed = portfolioDetailsSchema.parse({
      holdings: [
        { symbol: 'AAA.X', isin: 'XX0000000001', currency: 'EUR', quantity: 2,
          marketPrice: 10, valueInBaseCurrency: 20, assetClass: 'EQUITY' },
      ],
    })
    const consume = vi.fn((_details: PortfolioDetails): void => undefined)
    consume(parsed)
    expect(consume).toHaveBeenCalledWith(parsed)
  })
})
