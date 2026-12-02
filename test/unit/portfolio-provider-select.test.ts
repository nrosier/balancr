/**
 * The nullable per-tenant selector (#657, PR-5a).
 *
 * `selectPortfolioProvider` reads only the tenant's `portfolio_provider` column. It must
 * never decrypt a credential, and it must give each tenant its own answer when two
 * tenants share a database. The legacy `portfolioProvider()` stays Ghostfolio for every
 * tenant until its callers migrate.
 */
import { eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ghostfolioProvider } from '../../src/adapters/ghostfolio/provider.ts'
import { portfolioProvider, selectPortfolioProvider } from '../../src/adapters/portfolio/provider.ts'
import { wealthfolioProvider } from '../../src/adapters/wealthfolio/provider.ts'
import { applyMigrations } from '../../src/db/apply-migrations.ts'
import { createTestDb, type Db } from '../../src/db/index.ts'
import { tenantIntegrations } from '../../src/db/schema.ts'
import { activeSourceOf, importEnvIntegrationsOnce } from '../../src/db/tenant-integrations.ts'
import { getSoleTenantId } from '../../src/db/tenant.ts'
import { createSecondTenant } from '../helpers/second-tenant.ts'

type Choice = 'ghostfolio' | 'wealthfolio' | 'none'

// Counts every ciphertext handed to decryptField. The selector must leave the count alone.
const hoisted = vi.hoisted(() => ({ decryptCalls: 0 }))

vi.mock('../../src/db/field-crypto.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/db/field-crypto.ts')>()
  return {
    ...original,
    decryptField: (value: string) => {
      hoisted.decryptCalls += 1
      return original.decryptField(value)
    },
  }
})

// The selector must read only the column: neither the full-row reader nor the decrypting
// resolver may run. Both are spies over the real functions; everything else, `activeSourceOf`
// included, stays the real export.
const rowSpies = vi.hoisted(() => ({
  integrationsRow: undefined as unknown as import('vitest').Mock,
  resolvedIntegrations: undefined as unknown as import('vitest').Mock,
}))

vi.mock('../../src/db/tenant-integrations.ts', async () => {
  const actual = await vi.importActual<typeof import('../../src/db/tenant-integrations.ts')>(
    '../../src/db/tenant-integrations.ts',
  )
  rowSpies.integrationsRow = vi.fn(actual.integrationsRow)
  rowSpies.resolvedIntegrations = vi.fn(actual.resolvedIntegrations)
  return {
    ...actual,
    integrationsRow: rowSpies.integrationsRow,
    resolvedIntegrations: rowSpies.resolvedIntegrations,
  }
})

function freshDb(): Db {
  const { db } = createTestDb()
  applyMigrations(db as never)
  return db
}

function setChoice(db: Db, tenantId: string, choice: Choice): void {
  db.update(tenantIntegrations).set({ portfolioProvider: choice }).where(eq(tenantIntegrations.tenantId, tenantId)).run()
}

beforeEach(() => {
  hoisted.decryptCalls = 0
  rowSpies.integrationsRow.mockClear()
  rowSpies.resolvedIntegrations.mockClear()
})

describe('selectPortfolioProvider', () => {
  it.each([
    ['ghostfolio', ghostfolioProvider],
    ['wealthfolio', wealthfolioProvider],
    ['none', null],
  ] as const)('returns the expected provider for %s', (choice, expected) => {
    const db = freshDb()
    importEnvIntegrationsOnce(db)
    const tenantId = getSoleTenantId(db)
    setChoice(db, tenantId, choice)
    const selected = selectPortfolioProvider(db, tenantId)
    if (expected === null) {
      expect(selected).toBeNull()
    } else {
      expect(selected).toBe(expected)
    }
  })

  it('reads the column, so a changed choice changes the answer', () => {
    const db = freshDb()
    importEnvIntegrationsOnce(db)
    const tenantId = getSoleTenantId(db)
    expect(selectPortfolioProvider(db, tenantId)).toBe(ghostfolioProvider)
    setChoice(db, tenantId, 'wealthfolio')
    expect(selectPortfolioProvider(db, tenantId)).toBe(wealthfolioProvider)
    setChoice(db, tenantId, 'none')
    expect(selectPortfolioProvider(db, tenantId)).toBeNull()
  })

  it('never calls decryptField, for any choice', () => {
    const db = freshDb()
    importEnvIntegrationsOnce(db)
    const tenantId = getSoleTenantId(db)
    for (const choice of ['ghostfolio', 'wealthfolio', 'none'] as const) {
      setChoice(db, tenantId, choice)
      selectPortfolioProvider(db, tenantId)
    }
    expect(hoisted.decryptCalls).toBe(0)
  })

  it('reads only the column: never integrationsRow or resolvedIntegrations, for any choice', () => {
    const db = freshDb()
    importEnvIntegrationsOnce(db)
    const tenantId = getSoleTenantId(db)
    for (const choice of ['ghostfolio', 'wealthfolio', 'none'] as const) {
      setChoice(db, tenantId, choice)
      selectPortfolioProvider(db, tenantId)
    }
    expect(rowSpies.integrationsRow).not.toHaveBeenCalled()
    expect(rowSpies.resolvedIntegrations).not.toHaveBeenCalled()
    // `activeSourceOf` is still the real function, not a stub.
    expect(activeSourceOf('wealthfolio')).toBe('wealthfolio')
    expect(() => activeSourceOf('bogus' as never)).toThrow('unknown portfolio_provider: bogus')
  })

  it('gives two tenants in one database their own answers', () => {
    const db = freshDb()
    importEnvIntegrationsOnce(db)
    const first = getSoleTenantId(db)
    const second = createSecondTenant(db)
    setChoice(db, first, 'ghostfolio')
    setChoice(db, second, 'wealthfolio')
    expect(selectPortfolioProvider(db, first)).toBe(ghostfolioProvider)
    expect(selectPortfolioProvider(db, second)).toBe(wealthfolioProvider)

    setChoice(db, second, 'none')
    expect(selectPortfolioProvider(db, first)).toBe(ghostfolioProvider)
    expect(selectPortfolioProvider(db, second)).toBeNull()
  })

  it('throws when the tenant has no integrations row, rather than guessing', () => {
    const db = freshDb()
    expect(() => selectPortfolioProvider(db, 'no-such-tenant')).toThrow(/tenantIntegrations has no row for this tenant/)
  })

  it('throws on an out-of-range stored value, rather than returning undefined', () => {
    const db = freshDb()
    importEnvIntegrationsOnce(db)
    const tenantId = getSoleTenantId(db)
    // The column has no CHECK constraint, so only a raw write can store this.
    db.run(sql`UPDATE tenant_integrations SET portfolio_provider = 'bogus' WHERE tenant_id = ${tenantId}`)
    expect(() => selectPortfolioProvider(db, tenantId)).toThrow('unknown portfolio_provider: bogus')
  })
})

describe('activeSourceOf', () => {
  it('maps each stored choice to its source, and none to null', () => {
    expect(activeSourceOf('ghostfolio')).toBe('ghostfolio')
    expect(activeSourceOf('wealthfolio')).toBe('wealthfolio')
    expect(activeSourceOf('none')).toBeNull()
  })

  it('throws on an out-of-range value, rather than returning undefined', () => {
    expect(() => activeSourceOf('bogus' as never)).toThrow('unknown portfolio_provider: bogus')
  })
})

describe('legacy portfolioProvider()', () => {
  it('still returns Ghostfolio for a none tenant, so its callers are unchanged', () => {
    const db = freshDb()
    importEnvIntegrationsOnce(db)
    const tenantId = getSoleTenantId(db)
    setChoice(db, tenantId, 'none')
    expect(selectPortfolioProvider(db, tenantId)).toBeNull()
    expect(portfolioProvider(db, tenantId)).toBe(ghostfolioProvider)
  })
})
