alter table public.drills add column operation_expires_at timestamptz;

-- A pre-upgrade holder is not fenced by the new server deadline. Drain preview before switching RPCs.
do $$
begin
  if exists (select 1 from public.drills where operation_id is not null) then
    raise exception 'Drain MudLease operations before upgrading their locks';
  end if;
end;
$$;

grant update (operation_expires_at) on public.drills to service_role;
alter table public.drills add constraint mudlease_operation_has_deadline
  check ((operation_id is null) = (operation_expires_at is null));

-- The mandatory lock budget distinguishes current workers from pre-upgrade workers during deployment.
drop function public.mudlease_reserve(text, integer, text);
drop function public.mudlease_acquire(text, text, boolean);

create function public.mudlease_reserve(p_event text, p_size integer, p_operation text, p_lock_seconds integer)
returns text language plpgsql security invoker set search_path = pg_catalog as $$
declare
  slot text;
  reserved_at timestamptz;
begin
  perform pg_advisory_xact_lock(24512004);
  select s.id into slot
  from (select lpad(n::text, 2, '0') as id from generate_series(1, least(p_size, 20)) n) s
  where not exists (select 1 from public.drills d where d.queue_group_id = s.id)
    and not exists (select 1 from public.mudlease_queue_cooldowns c
                    where c.queue_group_id = s.id and c.reusable_at > clock_timestamp())
  order by s.id limit 1;
  if slot is not null then
    reserved_at := clock_timestamp();
    insert into public.drills (event_id, queue_group_id, ends_at, phase, operation_id, operation_expires_at)
    values (p_event, slot, reserved_at + interval '30 minutes', 'starting', p_operation,
      reserved_at + make_interval(secs => p_lock_seconds));
  end if;
  return slot;
end;
$$;

create function public.mudlease_acquire(p_event text, p_operation text, p_cleanup boolean, p_lock_seconds integer)
returns text language plpgsql security invoker set search_path = pg_catalog as $$
declare
  current_phase text;
  lock_deadline timestamptz;
  deadline timestamptz;
  checked_at timestamptz;
begin
  select d.phase, d.operation_expires_at, d.ends_at into current_phase, lock_deadline, deadline
  from public.drills d where d.event_id = p_event for update;
  if not found then return 'gone'; end if;
  checked_at := clock_timestamp();
  if p_cleanup then
    if current_phase <> 'closing' then
      if deadline > checked_at then return 'active'; end if;
      update public.drills set phase = 'closing' where event_id = p_event;
    end if;
  elsif current_phase <> 'active' or deadline <= checked_at then
    return 'gone';
  end if;
  if lock_deadline > checked_at then return 'busy'; end if;
  update public.drills set operation_id = p_operation,
    operation_expires_at = checked_at + make_interval(secs => p_lock_seconds) where event_id = p_event;
  return 'locked';
end;
$$;

revoke all on function public.mudlease_reserve(text, integer, text, integer),
  public.mudlease_acquire(text, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.mudlease_reserve(text, integer, text, integer),
  public.mudlease_acquire(text, text, boolean, integer) to service_role;

-- Member policies already depend on drill_members. A join back to drills here would recurse;
-- keep a projection of the deadline constrained and updated by the same foreign key.
alter table public.drills add unique (event_id, ends_at);
alter table public.drill_members add column drill_ends_at timestamptz;
update public.drill_members m set drill_ends_at = d.ends_at from public.drills d where m.event_id = d.event_id;
alter table public.drill_members alter column drill_ends_at set not null,
  drop constraint drill_members_event_id_fkey,
  add foreign key (event_id, drill_ends_at) references public.drills (event_id, ends_at) on update cascade on delete cascade;

create function public.mudlease_copy_member_deadline()
returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
begin
  select ends_at into new.drill_ends_at from public.drills where event_id = new.event_id for key share;
  return new;
end;
$$;
revoke all on function public.mudlease_copy_member_deadline() from public, anon, authenticated;
grant execute on function public.mudlease_copy_member_deadline() to service_role;
create trigger mudlease_member_deadline before insert on public.drill_members
  for each row execute function public.mudlease_copy_member_deadline();

revoke select on public.drill_members from authenticated;
grant select (event_id, account_id, member_role) on public.drill_members to authenticated;
alter policy drill_members_read_self on public.drill_members
  using (account_id = (select auth.uid()) and drill_ends_at > statement_timestamp());

create function public.mudlease_adopt(p_event text, p_account text, p_household text, p_source text)
returns text language plpgsql security invoker set search_path = pg_catalog as $$
declare
  chosen bigint;
  current_phase text;
  deadline timestamptz;
begin
  -- Serialize competing choices and the end marker in the same transaction.
  select phase, ends_at into current_phase, deadline from public.drills
    where event_id = p_event for update;
  if not found or current_phase <> 'active' or deadline <= clock_timestamp() or not exists (
    select 1 from public.drill_members where event_id = p_event and account_id = p_account and member_role = 'officer'
  ) then return 'forbidden'; end if;
  select statement_id into chosen from public.household_statements
    where event_id = p_event and household_id = p_household and source_id = p_source and not superseded;
  if not found then return 'missing'; end if;
  update public.household_statements set adopted = false
    where event_id = p_event and household_id = p_household and adopted and statement_id <> chosen;
  update public.household_statements set adopted = true where statement_id = chosen and not adopted;
  return 'adopted';
end;
$$;
revoke all on function public.mudlease_adopt(text, text, text, text) from public, anon, authenticated;
grant execute on function public.mudlease_adopt(text, text, text, text) to service_role;
