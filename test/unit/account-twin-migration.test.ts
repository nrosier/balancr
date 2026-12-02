/**
 * `account_map.actual_twin_id` (#657, the explicit Actual-to-Wealthfolio link).
 *
 * A nullable text column, set only on a Wealthfolio part row, holding the Balancr id of
 * the Actual row that already counts that money. The migration only adds the column, so
 * every existing row keeps its values and reads back with no twin.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { applyMigrations } from '../../src/db/apply-migrations.ts'
import { createTestDb } from '../../src/db/index.ts'
import { accountMap } from '../../src/db/schema.ts'
import { getSoleTenantId } from '../../src/db/tenant.ts'
import { seedPreMigrationDb } from '../helpers/pre-migration-db.ts'

let contexts: ReturnType<typeof createTestDb>[] = []

afterEach(() => {
  for (const context of contexts) context.sqlite.close()
  contexts = []
})

describe('account_map.actual_twin_id', () => {
  it('round-trips a twin id on a part row through the schema', () => {
    const context = createTestDb()
    contexts.push(context)
    applyMigrations(context.db as never)
    const tenantId = getSoleTenantId(context.db)

    const [actualRow] = context.db
      .insert(accountMap)
      .values({ tenantId, source: 'actual', externalId: 'a1', name: 'Broker', kind: 'investment' })
      .returning()
      .all()
    const [part] = context.db
      .insert(accountMap)
      .values({
        tenantId,
        source: 'wealthfolio',
        externalId: 'w1#holdings',
        name: 'Broker',
        kind: 'investment',
        actualTwinId: actualRow!.id,
      })
      .returning()
      .all()

    const read = context.db.select().from(accountMap).where(eq(accountMap.id, part!.id)).all()[0]
    expect(read?.actualTwinId).toBe(actualRow!.id)
    expect(context.db.select().from(accountMap).where(eq(accountMap.id, actualRow!.id)).all()[0]?.actualTwinId).toBeNull()
  })

  it('applies on a database with existing account rows and leaves them unlinked', () => {
    const context = createTestDb()
    contexts.push(context)
    seedPreMigrationDb(context.sqlite, '0051_concerned_kree')
    context.sqlite.prepare('insert into tenants (id, label, created_at) values (?, ?, ?)').run('t1', 't1', 1)
    const insert = context.sqlite.prepare(
      `insert into account_map (id, tenant_id, source, external_id, name, kind, include_in_net_worth,
        off_budget, dedupe_group, is_source_of_truth, decided_fields, created_at)
       values (?, 't1', ?, ?, ?, ?, 1, 0, ?, ?, ?, 1)`,
    )
    insert.run('r1', 'actual', 'a1', 'Broker', 'investment', 'g1', 1, '["dedupeGroup"]')
    insert.run('r2', 'ghostfolio', 'g1', 'Broker', 'investment', 'g1', 0, null)
    insert.run('r3', 'wealthfolio', 'w1#cash', 'Broker', 'cash', null, 1, null)

    applyMigrations(context.db as never)

    const rows = context.sqlite
      .prepare(
        'select id, source, external_id, dedupe_group, is_source_of_truth, decided_fields, actual_twin_id from account_map order by id',
      )
      .all()
    expect(rows).toEqual([
      { id: 'r1', source: 'actual', external_id: 'a1', dedupe_group: 'g1', is_source_of_truth: 1, decided_fields: '["dedupeGroup"]', actual_twin_id: null },
      { id: 'r2', source: 'ghostfolio', external_id: 'g1', dedupe_group: 'g1', is_source_of_truth: 0, decided_fields: null, actual_twin_id: null },
      { id: 'r3', source: 'wealthfolio', external_id: 'w1#cash', dedupe_group: null, is_source_of_truth: 1, decided_fields: null, actual_twin_id: null },
    ])
  })
})
