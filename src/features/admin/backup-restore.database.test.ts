// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const tables = [
  'profiles', 'user_settings', 'lesson_progress', 'lesson_attempts', 'attempt_answers',
  'assessment_attempts', 'assessment_attempt_answers', 'assessment_questions', 'assessment_catalog',
  'lesson_definitions', 'lesson_activity_keys', 'lesson_catalog', 'researcher_users', 'admin_users',
  'student_activity_days', 'lesson_active_time_segments', 'math_word_list_entries', 'public_content_pages',
];
let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    create function public.is_admin() returns boolean language sql stable as $$ select current_setting('test.admin',true)='true' $$;
    grant usage on schema auth,public to authenticated,anon,service_role;
    insert into auth.users values ('00000000-0000-0000-0000-000000000001');
    select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000001',false);`);
  await pg.exec(readFileSync('supabase/migrations/20261126080053_admin_system_backups.sql', 'utf8'));
  await pg.exec('set role service_role');
  await pg.query(`insert into public.system_backup_jobs(kind,request_key,source_ref)
    values ('backup','00000000-0000-0000-0000-000000000010','legacy-source')`);
  await pg.exec('reset role');
  for (const table of tables) {
    await pg.exec(table === 'profiles'
      ? 'create table public.profiles(user_id uuid primary key, username text)'
      : `create table public.${table}(id text primary key)`);
  }
  await pg.exec("insert into public.profiles values ('00000000-0000-0000-0000-000000000001','admin')");
  await pg.exec(readFileSync('supabase/migrations/20261201015753_admin_application_backup_workflow.sql', 'utf8'));
}, 15000);
beforeEach(async () => {
  await pg.exec("reset role; select set_config('test.admin','false',false); select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000001',false)");
});
afterAll(async () => { await pg?.close(); });

describe('legacy backup migration compatibility', () => {
  it('preserves old backup records and RPC permissions during rollout', async () => {
    const retained = await pg.query<{ count: number }>('select count(*)::int as count from public.system_backup_jobs');
    expect(retained.rows[0].count).toBe(1);
    const permissions = await pg.query<{ client_can_read: boolean; worker_can_claim: boolean }>(
      "select has_function_privilege('authenticated','public.get_system_backups()','execute') as client_can_read, has_function_privilege('service_role','public.claim_system_restore(uuid,uuid)','execute') as worker_can_claim",
    );
    expect(permissions.rows[0]).toEqual({ client_can_read: true, worker_can_claim: true });
    await pg.exec('set role authenticated');
    await expect(pg.query('select public.get_system_backups()')).rejects.toMatchObject({ code: '42501' });
    await expect(pg.query("select public.request_system_backup('00000000-0000-0000-0000-000000000020')")).rejects.toMatchObject({ code: '42501' });
    await expect(pg.query("select public.request_system_restore('00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000030')")).rejects.toMatchObject({ code: '42501' });
  });

  it('keeps new app-data snapshots admin-only and separate from Auth records', async () => {
    await pg.exec("set role authenticated; select set_config('test.admin','false',false)");
    await expect(pg.query('select public.get_application_backup_snapshot()')).rejects.toMatchObject({ code: '42501' });
    await pg.exec("select set_config('test.admin','true',false)");
    const result = await pg.query<{ snapshot: { records: Record<string, unknown[]>; schema: Record<string, string[]> } }>(
      'select public.get_application_backup_snapshot() as snapshot',
    );
    expect(Object.keys(result.rows[0].snapshot.records).sort()).toEqual([...tables].sort());
    expect(result.rows[0].snapshot.records.profiles).toEqual([{ user_id: '00000000-0000-0000-0000-000000000001', username: 'admin' }]);
    expect(JSON.stringify(result.rows[0].snapshot)).not.toContain('auth.users');
  });
});
