// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const tables = [
  'profiles', 'user_settings', 'lesson_progress', 'lesson_attempts', 'attempt_answers',
  'assessment_attempts', 'assessment_attempt_answers', 'assessment_questions', 'assessment_catalog',
  'lesson_definitions', 'lesson_activity_keys', 'lesson_catalog', 'researcher_users', 'admin_users',
  'student_activity_days', 'lesson_active_time_segments', 'math_word_list_entries', 'public_content_pages',
];
const migrationSql = readFileSync('supabase/migrations/20261201015753_admin_application_backup_workflow.sql', 'utf8');
let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    create function public.is_admin() returns boolean language sql stable as $$ select current_setting('test.admin',true)='true' $$;
    create function public.get_system_backups() returns jsonb language sql as $$ select '{}'::jsonb $$;
    create function public.request_system_backup(uuid) returns uuid language sql as $$ select null::uuid $$;
    create function public.request_system_restore(uuid,uuid) returns uuid language sql as $$ select null::uuid $$;
    create function public.record_system_backup_download(uuid) returns void language plpgsql as $$ begin return; end $$;
    create function public.claim_system_backup(uuid) returns void language plpgsql as $$ begin return; end $$;
    create function public.claim_system_restore(uuid,uuid) returns void language plpgsql as $$ begin return; end $$;
    grant execute on function public.get_system_backups(), public.request_system_backup(uuid),
      public.request_system_restore(uuid,uuid), public.record_system_backup_download(uuid),
      public.claim_system_backup(uuid), public.claim_system_restore(uuid,uuid) to authenticated, service_role;
    grant usage on schema auth,public to authenticated,anon,service_role;
    insert into auth.users values ('00000000-0000-0000-0000-000000000001','private@example.test');
    select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000001',false);`);
  for (const table of tables) {
    await pg.exec(table === 'profiles'
      ? 'create table public.profiles(user_id uuid primary key, username text)'
      : `create table public.${table}(id text primary key)`);
  }
  await pg.exec("insert into public.profiles values ('00000000-0000-0000-0000-000000000001','admin')");
  await pg.exec(readFileSync('supabase/migrations/20261201015753_admin_application_backup_workflow.sql', 'utf8'));
}, 15000);
afterAll(async () => { await pg?.close(); });

describe('application backup database boundary', () => {
  it('keeps legacy worker RPCs available during the additive rollout', async () => {
    expect(migrationSql).not.toMatch(/revoke execute on function public\.(get_system_backups|request_system_backup|request_system_restore|claim_system_backup|claim_system_restore)/);
    const result = await pg.query<{ authenticated_can_read: boolean; service_can_claim: boolean }>(
      "select has_function_privilege('authenticated','public.get_system_backups()','execute') as authenticated_can_read, has_function_privilege('service_role','public.claim_system_restore(uuid,uuid)','execute') as service_can_claim",
    );
    expect(result.rows[0]).toEqual({ authenticated_can_read: true, service_can_claim: true });
    expect(migrationSql).not.toMatch(/drop table\s+public\.system_backup_(jobs|events)/i);
    expect(migrationSql).not.toMatch(/grant\s+select,\s*insert\s+on\s+public\.application_backup_events\s+to\s+service_role/i);
  });

  it('adds backup audit APIs without mutating existing application records or schema', () => {
    expect(migrationSql).toMatch(/create table public\.application_backup_events/i);
    expect(migrationSql).not.toMatch(/\b(drop table|truncate|delete from)\b/i);
    expect(migrationSql).not.toMatch(/\b(insert into|update|delete from|alter table)\s+public\.(?!application_backup_events\b)/i);
  });

  it('restricts snapshot and audit history access to admins', async () => {
    const permissions = await pg.query<{ anon_can_snapshot: boolean; anon_can_audit: boolean; service_can_read_events: boolean }>(
      "select has_function_privilege('anon','public.get_application_backup_snapshot()','execute') as anon_can_snapshot, has_function_privilege('anon','public.record_application_backup_event(text,bigint,jsonb)','execute') as anon_can_audit, has_table_privilege('service_role','public.application_backup_events','select') as service_can_read_events",
    );
    expect(permissions.rows[0]).toEqual({ anon_can_snapshot: false, anon_can_audit: false, service_can_read_events: false });
    await pg.exec("set role authenticated; select set_config('test.admin','false',false)");
    await expect(pg.query('select public.get_application_backup_snapshot()')).rejects.toMatchObject({ code: '42501' });
    await expect(pg.query('select public.get_application_backup_history()')).rejects.toMatchObject({ code: '42501' });
    await expect(pg.query("select public.record_application_backup_event('export_succeeded')")).rejects.toMatchObject({ code: '42501' });
    await expect(pg.query('select * from public.application_backup_events')).rejects.toMatchObject({ code: '42501' });
  });

  it('returns only the allowlisted app records and current table-column contract', async () => {
    await pg.exec("set role authenticated; select set_config('test.admin','true',false)");
    const result = await pg.query<{ snapshot: { records: Record<string, unknown[]>; schema: Record<string, string[]> } }>(
      'select public.get_application_backup_snapshot() as snapshot',
    );
    expect(Object.keys(result.rows[0].snapshot.records).sort()).toEqual([...tables].sort());
    expect(result.rows[0].snapshot.records.profiles).toEqual([{ user_id: '00000000-0000-0000-0000-000000000001', username: 'admin' }]);
    expect(result.rows[0].snapshot.schema.profiles).toEqual(['user_id', 'username']);
    expect(JSON.stringify(result.rows[0].snapshot)).not.toContain('private@example.test');
  });

  it('records only bounded, non-content audit summaries', async () => {
    await pg.exec("set role authenticated; select set_config('test.admin','true',false)");
    await pg.query("select public.record_application_backup_event('export_succeeded',1024,'{\"accounts\":1,\"storageFiles\":0}'::jsonb)");
    await expect(pg.query("select public.record_application_backup_event('export_succeeded',1024,'{\"email\":\"private@example.test\"}'::jsonb)")).rejects.toThrow(/summary/i);
    const history = await pg.query<{ history: { event: string; archiveSizeBytes: number }[] }>('select public.get_application_backup_history() as history');
    expect(history.rows[0].history).toHaveLength(1);
    expect(history.rows[0].history[0]).toMatchObject({ event: 'export_succeeded', archiveSizeBytes: 1024 });
  });
});
