-- New downloadable application-data backup audit and snapshot APIs.
-- Legacy worker records and RPC permissions stay intact during rollout. Retire
-- those only after the old frontend and any external worker are confirmed idle.
begin;

create table public.application_backup_events (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  actor_id uuid references auth.users(id) on delete set null,
  event text not null check (event in ('export_succeeded','export_failed','import_validated','import_rejected')),
  archive_size_bytes bigint check (archive_size_bytes between 0 and 20971520),
  category_counts jsonb check (category_counts is null or jsonb_typeof(category_counts) = 'object')
);
create index application_backup_events_recent_idx on public.application_backup_events(occurred_at desc);
alter table public.application_backup_events enable row level security;
revoke all on public.application_backup_events from public, anon, authenticated, service_role;

create function public.get_application_backup_snapshot() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  if (select auth.uid()) is null or public.is_admin() is not true then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;

  -- All records are captured by one SELECT statement so the table values share
  -- one MVCC snapshot. Auth identities/passwords and schema/infrastructure are
  -- intentionally excluded.
  select jsonb_build_object(
    'records', jsonb_build_object(
      'profiles', coalesce((select jsonb_agg(to_jsonb(t)) from public.profiles t), '[]'::jsonb),
      'user_settings', coalesce((select jsonb_agg(to_jsonb(t)) from public.user_settings t), '[]'::jsonb),
      'lesson_progress', coalesce((select jsonb_agg(to_jsonb(t)) from public.lesson_progress t), '[]'::jsonb),
      'lesson_attempts', coalesce((select jsonb_agg(to_jsonb(t)) from public.lesson_attempts t), '[]'::jsonb),
      'attempt_answers', coalesce((select jsonb_agg(to_jsonb(t)) from public.attempt_answers t), '[]'::jsonb),
      'assessment_attempts', coalesce((select jsonb_agg(to_jsonb(t)) from public.assessment_attempts t), '[]'::jsonb),
      'assessment_attempt_answers', coalesce((select jsonb_agg(to_jsonb(t)) from public.assessment_attempt_answers t), '[]'::jsonb),
      'assessment_questions', coalesce((select jsonb_agg(to_jsonb(t)) from public.assessment_questions t), '[]'::jsonb),
      'assessment_catalog', coalesce((select jsonb_agg(to_jsonb(t)) from public.assessment_catalog t), '[]'::jsonb),
      'lesson_definitions', coalesce((select jsonb_agg(to_jsonb(t)) from public.lesson_definitions t), '[]'::jsonb),
      'lesson_activity_keys', coalesce((select jsonb_agg(to_jsonb(t)) from public.lesson_activity_keys t), '[]'::jsonb),
      'lesson_catalog', coalesce((select jsonb_agg(to_jsonb(t)) from public.lesson_catalog t), '[]'::jsonb),
      'researcher_users', coalesce((select jsonb_agg(to_jsonb(t)) from public.researcher_users t), '[]'::jsonb),
      'admin_users', coalesce((select jsonb_agg(to_jsonb(t)) from public.admin_users t), '[]'::jsonb),
      'student_activity_days', coalesce((select jsonb_agg(to_jsonb(t)) from public.student_activity_days t), '[]'::jsonb),
      'lesson_active_time_segments', coalesce((select jsonb_agg(to_jsonb(t)) from public.lesson_active_time_segments t), '[]'::jsonb),
      'math_word_list_entries', coalesce((select jsonb_agg(to_jsonb(t)) from public.math_word_list_entries t), '[]'::jsonb),
      'public_content_pages', coalesce((select jsonb_agg(to_jsonb(t)) from public.public_content_pages t), '[]'::jsonb)
    ),
    'schema', (
      select jsonb_object_agg(table_name, column_names)
      from (
        select table_name, jsonb_agg(column_name order by ordinal_position) as column_names
        from information_schema.columns
        where table_schema = 'public' and table_name = any(array[
          'profiles','user_settings','lesson_progress','lesson_attempts','attempt_answers',
          'assessment_attempts','assessment_attempt_answers','assessment_questions','assessment_catalog',
          'lesson_definitions','lesson_activity_keys','lesson_catalog','researcher_users','admin_users',
          'student_activity_days','lesson_active_time_segments','math_word_list_entries','public_content_pages'
        ])
        group by table_name
      ) columns_by_table
    )
  ) into result;

  if (select count(*) from jsonb_object_keys(result->'schema')) <> 18 or pg_column_size(result) > 20971520 then
    raise exception 'Application data exceeds the supported downloadable backup size or schema.';
  end if;
  return result;
end;
$$;

create function public.record_application_backup_event(
  p_event text,
  p_archive_size_bytes bigint default null,
  p_category_counts jsonb default null
) returns void
language plpgsql security definer set search_path = '' as $$
declare entry record;
begin
  if (select auth.uid()) is null or public.is_admin() is not true then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  if p_event not in ('export_succeeded','export_failed','import_validated','import_rejected')
    or (p_archive_size_bytes is not null and p_archive_size_bytes not between 0 and 20971520)
    or (p_category_counts is not null and (jsonb_typeof(p_category_counts) <> 'object' or pg_column_size(p_category_counts) > 2048)) then
    raise exception 'Invalid backup audit event.';
  end if;
  if p_category_counts is not null then
    for entry in select * from jsonb_each(p_category_counts) loop
      if entry.key not in ('accounts','lessons','lessonVersions','assessments','learning','researcherContent','storageFiles')
        or jsonb_typeof(entry.value) <> 'number'
        or (entry.value #>> '{}')::numeric < 0
        or (entry.value #>> '{}')::numeric <> trunc((entry.value #>> '{}')::numeric) then
        raise exception 'Invalid backup audit category summary.';
      end if;
    end loop;
  end if;
  insert into public.application_backup_events(actor_id,event,archive_size_bytes,category_counts)
  values((select auth.uid()),p_event,p_archive_size_bytes,p_category_counts);
end;
$$;

create function public.get_application_backup_history() returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if (select auth.uid()) is null or public.is_admin() is not true then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'occurredAt', occurred_at, 'event', event, 'archiveSizeBytes', archive_size_bytes,
      'categoryCounts', category_counts
    ) order by occurred_at desc)
    from (select occurred_at,event,archive_size_bytes,category_counts
      from public.application_backup_events order by occurred_at desc limit 50) recent
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.get_application_backup_snapshot(),
  public.record_application_backup_event(text,bigint,jsonb),
  public.get_application_backup_history() from public, anon, authenticated;
grant execute on function public.get_application_backup_snapshot(),
  public.record_application_backup_event(text,bigint,jsonb),
  public.get_application_backup_history() to authenticated;

commit;
