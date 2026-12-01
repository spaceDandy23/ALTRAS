begin;

create table public.system_backup_worker (
  singleton boolean primary key default true check (singleton),
  ready boolean not null default false,
  heartbeat_at timestamptz,
  source_ref text,
  reason text not null default 'Configure the trusted backup worker and encrypted archive storage.'
);
insert into public.system_backup_worker(singleton) values(true);

create table public.system_backup_jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('backup','restore')),
  status text not null default 'queued' check (status in ('queued','awaiting_approval','running','verifying','completed','failed')),
  requested_by uuid references auth.users(id) on delete set null,
  request_key uuid unique not null,
  source_backup_id uuid references public.system_backup_jobs(id),
  source_ref text not null,
  target_ref text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  verified_at timestamptz,
  lease_at timestamptz,
  worker_token uuid,
  artifact_path text,
  artifact_sha256 text,
  size_bytes bigint,
  coverage text not null default 'unverified' check (coverage in ('unverified','full')),
  app_revision text,
  schema_version text,
  error_message text,
  operator_note text
);
create unique index system_backup_one_running on public.system_backup_jobs ((true)) where status in ('running','verifying');
create index system_backup_history on public.system_backup_jobs(created_at desc);

create table public.system_backup_events (
  id bigint generated always as identity primary key,
  job_id uuid not null references public.system_backup_jobs(id),
  occurred_at timestamptz not null default now(),
  actor_id uuid,
  status text not null
);

alter table public.system_backup_worker enable row level security;
alter table public.system_backup_jobs enable row level security;
alter table public.system_backup_events enable row level security;
revoke all on public.system_backup_worker,public.system_backup_jobs,public.system_backup_events from public,anon,authenticated;
grant select,insert,update on public.system_backup_worker,public.system_backup_jobs to service_role;
grant select on public.system_backup_events to service_role;

create function public.record_system_backup_event() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='INSERT' or new.status is distinct from old.status then
    insert into public.system_backup_events(job_id,actor_id,status) values(new.id,(select auth.uid()),new.status);
  end if;
  return new;
end;
$$;
revoke all on function public.record_system_backup_event() from public,anon,authenticated;
create trigger system_backup_event after insert or update of status on public.system_backup_jobs
for each row execute function public.record_system_backup_event();

create function public.get_system_backups() returns jsonb
language plpgsql security definer set search_path='' as $$
declare worker public.system_backup_worker;
begin
  if (select auth.uid()) is null or public.is_admin() is not true then raise exception 'Admin access required.' using errcode='42501'; end if;
  select * into worker from public.system_backup_worker;
  return jsonb_build_object(
    'ready',worker.ready and worker.heartbeat_at > now()-interval '90 seconds',
    'reason',worker.reason,'sourceRef',worker.source_ref,
    'jobs',coalesce((select jsonb_agg(to_jsonb(j)-'artifact_path'-'worker_token'-'request_key' order by j.created_at desc)
      from (select * from public.system_backup_jobs order by created_at desc limit 50) j),'[]'::jsonb));
end;
$$;

create function public.request_system_backup(p_request_key uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare worker public.system_backup_worker; result uuid;
begin
  if (select auth.uid()) is null or public.is_admin() is not true then raise exception 'Admin access required.' using errcode='42501'; end if;
  if p_request_key is null then raise exception 'A request identifier is required.'; end if;
  perform pg_advisory_xact_lock(20261126,1);
  select id into result from public.system_backup_jobs where request_key=p_request_key and kind='backup';
  if result is not null then return result; end if;
  select * into worker from public.system_backup_worker;
  if worker.ready is not true or worker.heartbeat_at is null or worker.heartbeat_at < now()-interval '90 seconds' then
    raise exception 'Backup worker is not ready. Contact the project operator.';
  end if;
  select id into result from public.system_backup_jobs where kind='backup' and status in ('queued','running','verifying') order by created_at limit 1;
  if result is not null then return result; end if;
  insert into public.system_backup_jobs(kind,request_key,requested_by,source_ref)
  values('backup',p_request_key,(select auth.uid()),worker.source_ref) returning id into result;
  return result;
end;
$$;

create function public.request_system_restore(p_backup_id uuid,p_request_key uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare backup public.system_backup_jobs; result uuid;
begin
  if (select auth.uid()) is null or public.is_admin() is not true then raise exception 'Admin access required.' using errcode='42501'; end if;
  if p_request_key is null then raise exception 'A request identifier is required.'; end if;
  perform pg_advisory_xact_lock(20261126,1);
  select id into result from public.system_backup_jobs where request_key=p_request_key and kind='restore';
  if result is not null then return result; end if;
  select * into backup from public.system_backup_jobs where id=p_backup_id;
  if backup.kind is distinct from 'backup' or backup.status is distinct from 'completed' or backup.coverage <> 'full' or backup.verified_at is null then
    raise exception 'Choose a completed, verified full backup.';
  end if;
  select id into result from public.system_backup_jobs where source_backup_id=p_backup_id and status in ('awaiting_approval','running','verifying') limit 1;
  if result is not null then return result; end if;
  insert into public.system_backup_jobs(kind,status,request_key,requested_by,source_ref,target_ref,source_backup_id)
  values('restore','awaiting_approval',p_request_key,(select auth.uid()),backup.source_ref,backup.source_ref,backup.id) returning id into result;
  return result;
end;
$$;

create function public.claim_system_backup(p_worker_token uuid) returns public.system_backup_jobs
language plpgsql security definer set search_path='' as $$
declare result public.system_backup_jobs;
begin
  if p_worker_token is null then raise exception 'Worker token required.'; end if;
  perform pg_advisory_xact_lock(20261126,1);
  -- Expired work is preserved and surfaced; another worker never silently resumes it.
  update public.system_backup_jobs set status='failed',finished_at=now(),error_message='Worker interrupted. Request a new backup; existing files were preserved.'
    where status in ('running','verifying') and (lease_at is null or lease_at < now()-interval '120 seconds');
  if exists(select 1 from public.system_backup_jobs where status in ('running','verifying')) then return null; end if;
  select * into result from public.system_backup_jobs where kind='backup' and status='queued' order by created_at limit 1 for update;
  if result.id is null then return null; end if;
  update public.system_backup_jobs set status='running',worker_token=p_worker_token,started_at=now(),lease_at=now() where id=result.id returning * into result;
  return result;
end;
$$;
revoke all on function public.get_system_backups(),public.request_system_backup(uuid),public.request_system_restore(uuid,uuid),public.claim_system_backup(uuid) from public,anon,authenticated;
grant execute on function public.get_system_backups(),public.request_system_backup(uuid),public.request_system_restore(uuid,uuid) to authenticated;
grant execute on function public.claim_system_backup(uuid) to service_role;

create function public.claim_system_restore(p_job_id uuid,p_worker_token uuid) returns public.system_backup_jobs
language plpgsql security definer set search_path='' as $$
declare result public.system_backup_jobs;
begin
  if p_worker_token is null then raise exception 'Worker token required.'; end if;
  perform pg_advisory_xact_lock(20261126,1);
  if exists(select 1 from public.system_backup_jobs where status in ('running','verifying')) then raise exception 'Another backup or recovery is running.'; end if;
  update public.system_backup_jobs set status='running',worker_token=p_worker_token,started_at=now(),lease_at=now()
    where id=p_job_id and kind='restore' and status='awaiting_approval' returning * into result;
  if result.id is null then raise exception 'Pending restore request not found.'; end if;
  return result;
end;
$$;
revoke all on function public.claim_system_restore(uuid,uuid) from public,anon,authenticated;
grant execute on function public.claim_system_restore(uuid,uuid) to service_role;

create function public.record_system_backup_download(p_job_id uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  if (select auth.uid()) is null or public.is_admin() is not true then raise exception 'Admin access required.' using errcode='42501'; end if;
  if not exists(select 1 from public.system_backup_jobs where id=p_job_id and kind='backup' and status='completed' and coverage='full' and verified_at is not null) then
    raise exception 'Verified backup unavailable.';
  end if;
  insert into public.system_backup_events(job_id,actor_id,status) values(p_job_id,(select auth.uid()),'download-authorized');
end;
$$;
revoke all on function public.record_system_backup_download(uuid) from public,anon,authenticated;
grant execute on function public.record_system_backup_download(uuid) to authenticated;

commit;
