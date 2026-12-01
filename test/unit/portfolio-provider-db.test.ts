/**
 * Per-tenant portfolio provider storage (#657, PR-2): the 0051 backfill, the
 * resolver and availability shapes, env seeding, and tenant isolation.
 */
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { applyMigrations } from '../../src/db/apply-migrations.ts'
import { encryptField } from '../../src/db/field-crypto.ts'
import { createTestDb, type Db } from '../../src/db/index.ts'
import { tenantIntegrations } from '../../src/db/schema.ts'
import {
  importEnvIntegrationsOnce,
  integrationAvailability,
  resolvedIntegrations,
} from '../../src/db/tenant-integrations.ts'
import { getSoleTenantId } from '../../src/db/tenant.ts'
import { createTenantAndOwner } from '../../src/domain/tenant/provisioning.ts'
import { createSecondTenant } from '../helpers/second-tenant.ts'
import { seedPreMigrationDb } from '../helpers/pre-migration-db.ts'

const hoisted = vi.hoisted(() => ({
  envOverride: {} as Record<string, unknown>,
  decryptCalls: [] as string[],
}))

vi.mock('../../src/config.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/config.ts')>()
  return {
    ...original,
    config: new Proxy({ ...original.config } as typeof original.config, {
      get: (target, key, receiver) =>
        typeof key === 'string' && key in hoisted.envOverride
          ? hoisted.envOverride[key]
          : Reflect.get(target, key, receiver),
    }),
  }
})

// Records every ciphertext handed to decryptField, so a test can prove the raw
// '' sentinel never reaches it.
vi.mock('../../src/db/field-crypto.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/db/field-crypto.ts')>()
  return {
    ...original,
    decryptField: (value: string) => {
      hoisted.decryptCalls.push(value)
      return original.decryptField(value)
    },
  }
})

afterEach(() => {
  hoisted.envOverride = {}
  hoisted.decryptCalls = []
})

function freshDb(): Db {
  const { db } = createTestDb()
  applyMigrations(db as never)
  return db
}

function setRow(db: Db, tenantId: string, set: Partial<typeof tenantIntegrations.$inferInsert>): void {
  db.update(tenantIntegrations).set(set).where(eq(tenantIntegrations.tenantId, tenantId)).run()
}

describe('migration 0051 backfill', () => {
  it('selects ghostfolio only for a complete connection', () => {
    const context = createTestDb()
    seedPreMigrationDb(context.sqlite, '0050_slimy_toad')
    const insertTenant = context.sqlite.prepare('insert into tenants (id, label, created_at) values (?, ?, ?)')
    const insertIntegration = context.sqlite.prepare(
      `insert into tenant_integrations (
        tenant_id, actual_server_url, actual_password_enc, actual_sync_id,
        ghostfolio_url, ghostfolio_security_token_enc, ai_provider,
        ai_model_fast, ai_model_deep, ai_monthly_budget_eur_micro, updated_at
      ) values (?, '', '', '', ?, ?, 'gemini-aistudio', 'f', 'd', 0, 1)`,
    )
    const cases = [
      ['t-complete', 'https://gf.example.test', 'ciphertext'],
      ['t-url-only', 'https://gf.example.test', ''],
      ['t-token-only', '', 'ciphertext'],
      ['t-empty', '', ''],
    ] as const
    for (const [id, url, token] of cases) {
      insertTenant.run(id, id, 1)
      insertIntegration.run(id, url, token)
    }

    applyMigrations(context.db as never)

    const rows = context.sqlite
      .prepare('select tenant_id, portfolio_provider, wealthfolio_url, wealthfolio_pat_enc from tenant_integrations')
      .all() as {
      tenant_id: string
      portfolio_provider: string
      wealthfolio_url: string
      wealthfolio_pat_enc: string
    }[]
    const byId = Object.fromEntries(rows.map((r) => [r.tenant_id, r]))
    expect(byId['t-complete']?.portfolio_provider).toBe('ghostfolio')
    expect(byId['t-url-only']?.portfolio_provider).toBe('none')
    expect(byId['t-token-only']?.portfolio_provider).toBe('none')
    expect(byId['t-empty']?.portfolio_provider).toBe('none')
    for (const r of rows) {
      expect(r.wealthfolio_url).toBe('')
      expect(r.wealthfolio_pat_enc).toBe('')
    }
    context.sqlite.close()
  })
})

describe('new tenants and env seeding', () => {
  it('createTenantAndOwner starts on none', () => {
    const db = freshDb()
    const user = createTenantAndOwner(db, {
      label: 'New',
      identity: { sub: 'sub-1' },
      locale: 'en',
    })
    const availability = integrationAvailability(db, user.tenantId)
    expect(availability.portfolioProvider).toBe('none')
    expect(availability.portfolio).toBe(false)
  })

  it('seeds ghostfolio when both Ghostfolio env values are set', () => {
    const db = freshDb()
    importEnvIntegrationsOnce(db)
    expect(integrationAvailability(db, getSoleTenantId(db)).portfolioProvider).toBe('ghostfolio')
  })

  it.each([
    [{ GHOSTFOLIO_URL: '' }],
    [{ GHOSTFOLIO_SECURITY_TOKEN: '' }],
    [{ GHOSTFOLIO_URL: '', GHOSTFOLIO_SECURITY_TOKEN: '' }],
  ])('seeds none when the env pair is incomplete (%j)', (override) => {
    hoisted.envOverride = override
    const db = freshDb()
    importEnvIntegrationsOnce(db)
    expect(integrationAvailability(db, getSoleTenantId(db)).portfolioProvider).toBe('none')
  })

  it('introduces no WEALTHFOLIO_ environment variable', () => {
    for (const file of ['src/config.ts', '.env.example', 'compose.yaml']) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/WEALTHFOLIO_/)
    }
  })
})

describe('resolvedIntegrations', () => {
  it('never passes the empty sentinel to decryptField, and decrypts a stored PAT', () => {
    const db = freshDb()
    const tenantId = createSecondTenant(db)

    setRow(db, tenantId, { wealthfolioUrl: 'https://wf.example.test' })
    hoisted.decryptCalls = []
    expect(resolvedIntegrations(db, tenantId).wealthfolio).toEqual({
      url: 'https://wf.example.test',
      token: '',
    })
    expect(hoisted.decryptCalls).not.toContain('')

    const pat = encryptField('pat-secret')
    setRow(db, tenantId, { wealthfolioPatEnc: pat })
    hoisted.decryptCalls = []
    expect(resolvedIntegrations(db, tenantId).wealthfolio.token).toBe('pat-secret')
    expect(hoisted.decryptCalls).toContain(pat)
  })

  it('keeps tenants isolated: A on Wealthfolio, B on Ghostfolio', () => {
    const db = freshDb()
    importEnvIntegrationsOnce(db)
    const b = getSoleTenantId(db)
    const a = createSecondTenant(db, 'A')
    setRow(db, a, {
      portfolioProvider: 'wealthfolio',
      wealthfolioUrl: 'https://wf-a.example.test',
      wealthfolioPatEnc: encryptField('pat-a'),
    })

    const ra = resolvedIntegrations(db, a)
    const rb = resolvedIntegrations(db, b)
    expect(ra.portfolioProvider).toBe('wealthfolio')
    expect(ra.wealthfolio).toEqual({ url: 'https://wf-a.example.test', token: 'pat-a' })
    expect(ra.ghostfolio).toEqual({ url: '', token: '' })
    expect(rb.portfolioProvider).toBe('ghostfolio')
    expect(rb.wealthfolio).toEqual({ url: '', token: '' })
    expect(rb.ghostfolio.token).toBe('test-token')
  })
})

describe('integrationAvailability', () => {
  const providers = ['ghostfolio', 'wealthfolio', 'none'] as const

  for (const provider of providers) {
    for (const gf of [true, false]) {
      for (const wf of [true, false]) {
        it(`provider=${provider} ghostfolioComplete=${String(gf)} wealthfolioComplete=${String(wf)}`, () => {
          const db = freshDb()
          const tenantId = createSecondTenant(db)
          setRow(db, tenantId, {
            portfolioProvider: provider,
            ghostfolioUrl: gf ? 'https://gf.example.test' : '',
            ghostfolioSecurityTokenEnc: gf ? encryptField('t') : '',
            wealthfolioUrl: wf ? 'https://wf.example.test' : '',
            wealthfolioPatEnc: wf ? encryptField('p') : '',
          })

          const availability = integrationAvailability(db, tenantId)
          expect(availability.ghostfolio).toBe(gf)
          expect(availability.portfolioProvider).toBe(provider)
          const expected = provider === 'ghostfolio' ? gf : provider === 'wealthfolio' ? wf : false
          expect(availability.portfolio).toBe(expected)
        })
      }
    }
  }

  it('a URL without a PAT, or a PAT without a URL, is incomplete', () => {
    const db = freshDb()
    const tenantId = createSecondTenant(db)
    setRow(db, tenantId, { portfolioProvider: 'wealthfolio', wealthfolioUrl: 'https://wf.example.test' })
    expect(integrationAvailability(db, tenantId).portfolio).toBe(false)
    setRow(db, tenantId, { wealthfolioUrl: '', wealthfolioPatEnc: encryptField('p') })
    expect(integrationAvailability(db, tenantId).portfolio).toBe(false)
  })
})
