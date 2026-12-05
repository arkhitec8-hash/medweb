// Shared harness: boots every migration in an in-memory PGlite (Postgres compiled to WASM).
// Local only: nothing here talks to Supabase or any network service.
//
// Emulates the parts of Supabase that the migrations and the security model depend on:
//   * roles anon, authenticated, service_role (bypassrls), authenticator
//   * auth.users and auth.uid()/auth.jwt()/auth.role() reading request.jwt.claims, as on Supabase
//   * Supabase's stock default privileges in public: anything postgres creates there is granted
//     ALL to anon, authenticated and service_role. A table or function the migrations forget to
//     lock down is therefore reachable by anon here, exactly as it would be on the real project.
// Not emulated: GoTrue (sign-up, email confirmation), PostgREST's own request handling, storage
// policies, realtime. See README.md for what must be checked by hand.
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

export const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url));
export const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const SHIM = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role authenticator noinherit;
  grant anon, authenticated, service_role to authenticator;
  create schema auth;
  create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}'::jsonb);
  create function auth.jwt() returns jsonb language sql stable as
    $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
  create function auth.role() returns text language sql stable as
    $$ select nullif(auth.jwt() ->> 'role', '') $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on all functions in schema auth to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;

export async function migrationFiles() {
  return (await readdir(migrationsDir)).filter((n) => /^\d{4}_.*\.sql$/.test(n)).sort();
}

export async function runMigrations(db) {
  const files = await migrationFiles();
  for (const name of files) {
    const text = await readFile(migrationsDir + name, 'utf8');
    try {
      await db.exec(text);
    } catch (e) {
      e.message = `${name}: ${e.message}`;
      throw e;
    }
  }
  return files;
}

/** A fresh database with the Supabase shim and all migrations applied. */
export async function boot({ users = [] } = {}) {
  const db = new PGlite();
  await db.exec(SHIM);
  await runMigrations(db);
  if (users.length) {
    await db.query(`insert into auth.users (id, email) select u, u::text || '@example.test' from unnest($1::uuid[]) u`, [users]);
  }
  return db;
}

/**
 * Run SQL as a given user, the way PostgREST would: role authenticated (or anon when uid is
 * null) with the JWT claims set. Always resets to the owner role afterwards.
 */
export function actor(db) {
  async function as(uid, q, params) {
    const role = uid ? 'authenticated' : 'anon';
    const claims = uid ? { sub: uid, role } : { role };
    await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify(claims)]);
    await db.exec(`set role ${role}`);
    let result;
    try {
      result = await db.query(q, params);
    } catch (e) {
      // Inside an aborted transaction even RESET ROLE fails; the caller's ROLLBACK resets it.
      await db.exec('reset role').catch(() => {});
      throw e;
    }
    await db.exec('reset role');
    return result;
  }
  async function tryAs(uid, q, params) {
    try {
      const r = await as(uid, q, params);
      return { ok: true, rows: r.rows, affected: r.affectedRows ?? 0 };
    } catch (e) {
      return { ok: false, code: e.code, message: e.message, detail: e.detail };
    }
  }
  /** First column of the first row, as that user. */
  async function val(uid, q, params) {
    const r = await as(uid, q, params);
    const row = r.rows[0];
    return row ? Object.values(row)[0] : undefined;
  }
  const sql = (q, p) => db.query(q, p);
  return { as, tryAs, val, sql };
}

/** Run fn inside a transaction that is always rolled back (keeps fixtures identical). */
export async function rolledBack(db, fn) {
  await db.exec('begin');
  try {
    return await fn();
  } finally {
    await db.exec('rollback');
  }
}
