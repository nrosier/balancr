/**
 * Test plumbing for the Wealthfolio adapter (#657): a migrated database whose tenant
 * points at a fake server, and the fake's token.
 */
import { eq } from 'drizzle-orm'
import { applyMigrations } from '../../src/db/apply-migrations.ts'
import { encryptField } from '../../src/db/field-crypto.ts'
import { createTestDb, type Db } from '../../src/db/index.ts'
import { tenantIntegrations } from '../../src/db/schema.ts'
import { getSoleTenantId } from '../../src/db/tenant.ts'
import { importEnvIntegrationsOnce } from '../../src/db/tenant-integrations.ts'

/** Looks like a real token and is not one. Tests scan output for it. */
export const TEST_PAT = 'wfp_TESTONLY_0123456789abcdef'

export function wealthfolioDb(url: string, pat: string = TEST_PAT): { db: Db; tenantId: string } {
  const { db } = createTestDb()
  applyMigrations(db as never)
  importEnvIntegrationsOnce(db)
  const tenantId = getSoleTenantId(db)
  pointTenantAt(db, tenantId, url, pat)
  return { db, tenantId }
}

export function pointTenantAt(db: Db, tenantId: string, url: string, pat: string): void {
  db.update(tenantIntegrations)
    .set({
      portfolioProvider: 'wealthfolio',
      wealthfolioUrl: url,
      wealthfolioPatEnc: encryptField(pat),
    })
    .where(eq(tenantIntegrations.tenantId, tenantId))
    .run()
}
