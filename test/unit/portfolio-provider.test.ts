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
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import type {
  accountsSchema,
  performanceSchema,
  portfolioDetailsSchema,
} from '../../src/adapters/ghostfolio/types.ts'
import { GhostfolioError } from '../../src/adapters/ghostfolio/client.ts'
import { isPortfolioSource, portfolioProvider } from '../../src/adapters/portfolio/provider.ts'
import {
  PortfolioError,
  type PortfolioAccounts,
  type PortfolioDetails,
  type PortfolioPerformance,
} from '../../src/adapters/portfolio/types.ts'
import { createTestDb } from '../../src/db/index.ts'

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

// Compile-time only. `never` would make the exported alias useless, so a drift is
// caught below by assigning `true` to each pin: `tsc -b` fails on a mismatch.
export type DetailsPinned = Equal<PortfolioDetails, z.infer<typeof portfolioDetailsSchema>> extends true ? true : never
export type PerformancePinned = Equal<PortfolioPerformance, z.infer<typeof performanceSchema>> extends true ? true : never
export type AccountsPinned = Equal<PortfolioAccounts, z.infer<typeof accountsSchema>> extends true ? true : never

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : walk(path)
    return /\.(ts|tsx)$/.test(name) ? [path] : []
  })

describe('adapters/ghostfolio import boundary', () => {
  it('is imported only by the adapter itself, the fake backend and the settings route', () => {
    const allowed = (file: string): boolean =>
      file.startsWith('src/adapters/ghostfolio/') ||
      file.startsWith('scripts/fake-backend/') ||
      file === 'src/server/routes/settings.ts' ||
      // Tests of the adapter itself, and fixtures that mock or drive it.
      file.startsWith('test/')

    const importsGhostfolio = /(?:from|import\()\s*['"][^'"]*adapters\/ghostfolio\/[^'"]*['"]/
    const offenders = [...walk('src'), ...walk('scripts'), ...walk('web/src')]
      .filter((file) => !allowed(file))
      .filter((file) => importsGhostfolio.test(readFileSync(file, 'utf8')))
    expect(offenders).toEqual([])
  })

  it('lets only settings.ts import it from the server, and only for the two Ghostfolio-specific names', () => {
    const settings = readFileSync('src/server/routes/settings.ts', 'utf8')
    const lines = settings.split('\n').filter((l) => /adapters\/ghostfolio\//.test(l) && /^import/.test(l))
    expect(lines).toEqual([
      "import { resetGhostfolioToken } from '../../adapters/ghostfolio/client.ts'",
      "import { authSchema } from '../../adapters/ghostfolio/types.ts'",
    ])
  })
})

describe('portfolioProvider', () => {
  it('returns the Ghostfolio provider unconditionally', () => {
    const { db } = createTestDb()
    const provider = portfolioProvider(db, 'any-tenant')
    expect(provider).not.toBeNull()
    expect(provider.source).toBe('ghostfolio')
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

const pins: [DetailsPinned, PerformancePinned, AccountsPinned] = [true, true, true]
it('pins the normalized shapes to the Ghostfolio-inferred ones (checked by tsc)', () => {
  expect(pins).toEqual([true, true, true])
})
