// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
}, 15000);
afterAll(async () => { await pg?.close(); });

describe('admin backup boundary', () => {
  it('denies students/researchers and blocks direct queue writes even for admins', async () => {
    await pg.exec("set role authenticated; select set_config('test.admin','false',false)");
    await expect(pg.query('select public.get_system_backups()')).rejects.toMatchObject({ code: '42501' });
    await pg.exec("select set_config('test.admin','true',false)");
    await expect(pg.exec("insert into public.system_backup_jobs(kind) values('backup')")).rejects.toMatchObject({ code: '42501' });
    await expect(pg.exec('select * from public.system_backup_jobs')).rejects.toMatchObject({ code: '42501' });
  });
  it('requires a live configured worker, coalesces duplicate requests, and records history', async () => {
    await pg.exec("reset role; select set_config('test.admin','true',false)");
    await expect(pg.query("select public.request_system_backup('00000000-0000-0000-0000-000000000010')")).rejects.toThrow('Backup worker is not ready');
    await pg.exec("update public.system_backup_worker set ready=true, heartbeat_at=now(), source_ref='source-project'");
    await pg.exec('set role authenticated');
    const first = await pg.query<{ id: string }>("select public.request_system_backup('00000000-0000-0000-0000-000000000010') as id");
    const duplicate = await pg.query<{ id: string }>("select public.request_system_backup('00000000-0000-0000-0000-000000000011') as id");
    expect(first.rows[0].id).toBe(duplicate.rows[0].id);
    const history = await pg.query<{ result: { jobs: { id: string; status: string }[]; ready: boolean } }>('select public.get_system_backups() as result');
    expect(history.rows[0].result.ready).toBe(true);
    expect(history.rows[0].result.jobs).toHaveLength(1);
    await pg.exec("reset role; update public.system_backup_jobs set status='failed', error_message='Interrupted worker' where kind='backup'");
  });
  it('never allows restore of an unverified or incomplete backup', async () => {
    await pg.exec("set role authenticated; select set_config('test.admin','true',false)");
    await expect(pg.query("select public.request_system_restore('00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000020')")).rejects.toThrow('verified full backup');
    await pg.exec('reset role');
    const audit = await pg.query<{ count: number }>('select count(*)::int as count from public.system_backup_events');
    expect(audit.rows[0].count).toBeGreaterThan(0);
  });
  it('fences duplicate workers, preserves expired jobs, and restricts recovery approval to the operator', async () => {
    await pg.exec("reset role; update public.system_backup_worker set ready=true,heartbeat_at=now()");
    await pg.exec("set role authenticated; select set_config('test.admin','true',false)");
    const created = await pg.query<{ id: string }>("select public.request_system_backup('00000000-0000-0000-0000-000000000030') as id");
    await expect(pg.query("select public.claim_system_backup('00000000-0000-0000-0000-000000000040')")).rejects.toMatchObject({ code: '42501' });
    await pg.exec('set role service_role');
    const claim = await pg.query<{ job: { id: string } }>("select to_jsonb(public.claim_system_backup('00000000-0000-0000-0000-000000000040')) as job");
    expect(claim.rows[0].job.id).toBe(created.rows[0].id);
    const second = await pg.query<{ job: { id: string | null } | null }>("select to_jsonb(public.claim_system_backup('00000000-0000-0000-0000-000000000041')) as job");
    expect(second.rows[0].job?.id).toBeFalsy();
    await pg.query("update public.system_backup_jobs set lease_at=now()-interval '3 minutes' where id=$1", [created.rows[0].id]);
    await pg.exec("select public.claim_system_backup('00000000-0000-0000-0000-000000000041')");
    const expired = await pg.query<{ status: string }>('select status from public.system_backup_jobs where id=$1', [created.rows[0].id]);
    expect(expired.rows[0].status).toBe('failed');
    await pg.query("update public.system_backup_jobs set status='completed',coverage='full',verified_at=now() where id=$1", [created.rows[0].id]);
    await pg.exec('set role authenticated');
    const restore = await pg.query<{ id: string }>('select public.request_system_restore($1,$2) as id', [created.rows[0].id, '00000000-0000-0000-0000-000000000050']);
    await expect(pg.query('select public.claim_system_restore($1,$2)', [restore.rows[0].id, '00000000-0000-0000-0000-000000000060'])).rejects.toMatchObject({ code: '42501' });
    await pg.exec('set role service_role');
    await pg.query('select public.claim_system_restore($1,$2)', [restore.rows[0].id, '00000000-0000-0000-0000-000000000060']);
    await expect(pg.query('select public.claim_system_restore($1,$2)', [restore.rows[0].id, '00000000-0000-0000-0000-000000000061'])).rejects.toThrow('Another backup or recovery');
  });
});
