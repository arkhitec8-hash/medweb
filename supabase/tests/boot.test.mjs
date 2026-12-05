// Migrations boot from scratch, and running them all a second time changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { boot, actor, runMigrations, migrationFiles, migrationsDir, id } from './lib.mjs';
import { seedPatient } from './fixtures.mjs';

// Everything a migration defines, as text, so two runs can be compared.
const FINGERPRINT = `
  select 'rel ' || c.relname || ' ' || c.relkind::text || ' rls=' || c.relrowsecurity || ' acl=' || coalesce(c.relacl::text, '')
    from pg_class c where c.relnamespace = 'public'::regnamespace
  union all select 'col ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' nn=' || a.attnotnull
    from pg_attribute a join pg_class c on c.oid = a.attrelid
   where c.relnamespace = 'public'::regnamespace and a.attnum > 0 and not a.attisdropped
  union all select 'con ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
    from pg_constraint where connamespace = 'public'::regnamespace
  union all select 'pol ' || polrelid::regclass || ' ' || polname || ' ' || polcmd::text || ' '
                   || coalesce(pg_get_expr(polqual, polrelid), '') || ' / ' || coalesce(pg_get_expr(polwithcheck, polrelid), '')
    from pg_policy
  union all select 'trg ' || tgrelid::regclass || ' ' || tgname || ' ' || pg_get_triggerdef(oid)
    from pg_trigger where not tgisinternal
  union all select 'fn ' || p.oid::regprocedure || ' def=' || p.prosecdef || ' acl=' || coalesce(p.proacl::text, '') || ' ' || md5(p.prosrc)
    from pg_proc p where p.pronamespace = 'public'::regnamespace
  order by 1`;

test('every migration is one transaction', async () => {
  for (const name of await migrationFiles()) {
    const text = (await readFile(migrationsDir + name, 'utf8')).replace(/--.*$/gm, '').trim();
    assert.match(text, /^begin;/i, `${name} starts with begin`);
    assert.match(text, /commit;$/i, `${name} ends with commit`);
    assert.equal((text.match(/^\s*(begin|commit);/gim) ?? []).length, 2, `${name} has exactly one begin/commit pair`);
  }
});

test('migrations boot from scratch and are idempotent (second run changes nothing, data survives)', async () => {
  const OWNER = id(1);
  const db = await boot({ users: [OWNER] });
  const { val } = actor(db);
  const before = (await db.query(FINGERPRINT)).rows.map((r) => Object.values(r)[0]);
  assert.ok(before.length > 300);
  const P = await val(OWNER, `select create_patient('UTC')`);
  const rec = await seedPatient(val, OWNER, P);
  const counts = async () => (await db.query(`select (select count(*) from dose_event) d, (select count(*) from symptom_entry) s,
                                                    (select count(*) from audit_log) a`)).rows[0];
  const countsBefore = await counts();

  await runMigrations(db); // second run over a populated database
  const after = (await db.query(FINGERPRINT)).rows.map((r) => Object.values(r)[0]);
  assert.deepEqual(after, before);
  assert.deepEqual(await counts(), countsBefore);
  // And the system still works after the re-run.
  const res = await val(OWNER, `select check_dose($1, 1)`, [rec.regimen]);
  assert.equal(typeof res.within_recorded_limits, 'boolean');
  await db.close();
});

test('a failing migration leaves nothing behind (single transaction)', async () => {
  const db = await boot();
  await assert.rejects(db.exec(`begin; create table public.should_vanish (id int); select 1/0; commit;`));
  await db.exec('rollback');
  assert.equal((await db.query(`select to_regclass('public.should_vanish') r`)).rows[0].r, null);
  await db.close();
});
