alter table public.drills
  add column phase text not null default 'active' check (phase in ('starting', 'active', 'closing')),
  add column operation_id text;

create table public.mudlease_queue_cooldowns (
  queue_group_id text primary key,
  reusable_at timestamptz not null
);
alter table public.mudlease_queue_cooldowns enable row level security;
revoke all on public.mudlease_queue_cooldowns from public, anon, authenticated;
grant select, insert, update on public.mudlease_queue_cooldowns to service_role;

revoke select on public.drills from authenticated;
grant select (event_id, queue_group_id, ends_at) on public.drills to authenticated;
grant update (phase, ends_at, operation_id) on public.drills to service_role;
grant select, delete on public.drill_members to service_role;
grant delete on public.households to service_role;
grant update (receipt_handle) on public.leases to service_role;

create function public.mudlease_reserve(p_event text, p_size integer, p_operation text)
returns text language plpgsql security invoker set search_path = pg_catalog as $$
declare
  slot text;
begin
  perform pg_advisory_xact_lock(24512004);
  select s.id into slot
  from (select lpad(n::text, 2, '0') as id from generate_series(1, least(p_size, 20)) n) s
  where not exists (select 1 from public.drills d where d.queue_group_id = s.id)
    and not exists (select 1 from public.mudlease_queue_cooldowns c
                    where c.queue_group_id = s.id and c.reusable_at > clock_timestamp())
  order by s.id limit 1;
  if slot is not null then
    insert into public.drills (event_id, queue_group_id, ends_at, phase, operation_id)
    values (p_event, slot, clock_timestamp() + interval '2 hours', 'starting', p_operation);
  end if;
  return slot;
end;
$$;

create function public.mudlease_mark_end(p_event text)
returns boolean language plpgsql security invoker set search_path = pg_catalog as $$
begin
  update public.drills set phase = 'closing', ends_at = least(ends_at, clock_timestamp())
  where event_id = p_event and phase <> 'closing';
  return found;
end;
$$;

create function public.mudlease_acquire(p_event text, p_operation text, p_cleanup boolean)
returns text language plpgsql security invoker set search_path = pg_catalog as $$
declare
  current_phase text;
  current_operation text;
  deadline timestamptz;
begin
  select d.phase, d.operation_id, d.ends_at into current_phase, current_operation, deadline
  from public.drills d where d.event_id = p_event for update;
  if not found then return 'gone'; end if;
  if p_cleanup then
    if current_phase <> 'closing' then
      if deadline > clock_timestamp() then return 'active'; end if;
      update public.drills set phase = 'closing' where event_id = p_event;
    end if;
  elsif current_phase <> 'active' or deadline <= clock_timestamp() then
    return 'gone';
  end if;
  if current_operation is not null then return 'busy'; end if;
  update public.drills set operation_id = p_operation where event_id = p_event;
  return 'locked';
end;
$$;

create function public.mudlease_release_slot(p_event text, p_operation text, p_reusable_at timestamptz)
returns boolean language plpgsql security invoker set search_path = pg_catalog as $$
declare
  slot text;
begin
  delete from public.drills where event_id = p_event and phase = 'closing' and operation_id = p_operation
  returning queue_group_id into slot;
  if slot is null then return false; end if;
  -- PurgeQueue can still delete newly sent messages for a minute after acknowledgement.
  insert into public.mudlease_queue_cooldowns values (slot, greatest(p_reusable_at, clock_timestamp() + interval '60 seconds'))
    on conflict (queue_group_id) do update set reusable_at = excluded.reusable_at;
  return true;
end;
$$;

create function public.mudlease_check_lease_drill()
returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
declare
  current_phase text;
  deadline timestamptz;
begin
  select phase, ends_at into current_phase, deadline from public.drills where event_id = new.event_id for update;
  if not found or current_phase <> 'active' or deadline <= clock_timestamp() then
    raise check_violation using message = 'Drill is not active';
  end if;
  if tg_op = 'UPDATE' and old.completion_report is distinct from new.completion_report
    and (old.completion_report is not null or new.expires_at <= clock_timestamp()) then
    raise check_violation using message = 'Lease can no longer be completed';
  end if;
  return new;
end;
$$;

create trigger mudlease_lease_requires_active_drill before insert or update of completion_report on public.leases
  for each row execute function public.mudlease_check_lease_drill();

revoke all on function public.mudlease_reserve(text, integer, text), public.mudlease_mark_end(text),
  public.mudlease_acquire(text, text, boolean), public.mudlease_release_slot(text, text, timestamptz),
  public.mudlease_check_lease_drill() from public, anon, authenticated;
grant execute on function public.mudlease_reserve(text, integer, text), public.mudlease_mark_end(text),
  public.mudlease_acquire(text, text, boolean), public.mudlease_release_slot(text, text, timestamptz),
  public.mudlease_check_lease_drill() to service_role;
