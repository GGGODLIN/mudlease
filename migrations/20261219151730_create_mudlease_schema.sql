create extension if not exists "btree_gist" with schema extensions cascade;

create table public.drills (
  event_id text primary key,
  queue_group_id text not null unique,
  ends_at timestamptz not null
);

create table public.drill_members (
  event_id text not null references public.drills on delete cascade,
  account_id text not null unique,
  member_role text not null check (member_role in ('officer', 'team_a', 'team_b')),
  primary key (event_id, account_id),
  unique (event_id, member_role)
);

create table public.households (
  event_id text not null references public.drills on delete cascade,
  household_id text not null,
  primary key (event_id, household_id)
);

create table public.tasks (
  event_id text not null,
  task_id text not null,
  household_id text not null,
  dead_lettered boolean not null default false,
  primary key (event_id, task_id),
  unique (event_id, household_id),
  foreign key (event_id, household_id) references public.households on delete cascade
);

create table public.task_contacts (
  event_id text not null,
  task_id text not null,
  address text not null,
  phone text not null,
  primary key (event_id, task_id),
  foreign key (event_id, task_id) references public.tasks on delete cascade
);

create table public.leases (
  event_id text not null,
  task_id text not null,
  lease_id integer not null check (lease_id > 0),
  holder_account_id text not null,
  message_id text not null,
  receipt_handle text not null,
  starts_at timestamptz not null,
  expires_at timestamptz not null,
  completion_report text check (btrim(completion_report) <> ''),
  cleanup_receipt text check (cleanup_receipt is null or completion_report is not null),
  primary key (event_id, task_id, lease_id),
  foreign key (event_id, task_id) references public.tasks on delete cascade,
  foreign key (event_id, holder_account_id) references public.drill_members on delete cascade,
  check (starts_at < expires_at),
  -- A clock-dependent index predicate cannot enforce exclusivity as time advances.
  exclude using gist (
    event_id extensions.gist_text_ops with =,
    task_id extensions.gist_text_ops with =,
    tstzrange(starts_at, expires_at, '[)') with &&
  )
);

create unique index leases_one_completion_per_task on public.leases (event_id, task_id)
  where completion_report is not null;

create table public.household_statements (
  statement_id bigint generated always as identity primary key,
  event_id text not null,
  household_id text not null,
  source_id text not null,
  source_type text not null,
  original_text text not null,
  observed_at timestamptz not null,
  needs_clearing boolean not null,
  superseded boolean not null default false,
  adopted boolean not null default false,
  foreign key (event_id, household_id) references public.households on delete cascade,
  check (not (superseded and adopted))
);

create unique index household_statements_current_source on public.household_statements (event_id, household_id, source_id)
  where not superseded;
create unique index household_statements_adopted on public.household_statements (event_id, household_id)
  where adopted;

alter table public.drills enable row level security;
alter table public.drill_members enable row level security;
alter table public.households enable row level security;
alter table public.tasks enable row level security;
alter table public.task_contacts enable row level security;
alter table public.leases enable row level security;
alter table public.household_statements enable row level security;

-- Bootstrap and teardown need to run before and after any panel's session.
grant select, insert, delete on public.drills to service_role;
grant insert on public.drill_members to service_role;
grant insert on public.households to service_role;
grant insert on public.tasks to service_role;
grant insert on public.task_contacts to service_role;
grant insert on public.household_statements to service_role;

grant select on public.drills to authenticated;
grant select on public.drill_members to authenticated;
grant select on public.households to authenticated;
grant select, update (dead_lettered) on public.tasks to authenticated;
grant select on public.task_contacts to authenticated;
-- Issuing a lease requires a trusted queue delivery; a panel cannot mint leases or read queue handles.
grant select (event_id, task_id, lease_id, holder_account_id, starts_at, expires_at, completion_report),
  update (completion_report) on public.leases to authenticated;
grant select, update (adopted) on public.household_statements to authenticated;

create policy drill_members_read_self on public.drill_members for select to authenticated
  using (account_id = (select auth.uid()));

create policy drills_read_own on public.drills for select to authenticated
  using (exists (
    select 1 from public.drill_members m where m.event_id = drills.event_id and m.account_id = (select auth.uid())
  ));

create policy households_read_officer on public.households for select to authenticated
  using (exists (
    select 1 from public.drill_members m
    where m.event_id = households.event_id and m.account_id = (select auth.uid()) and m.member_role = 'officer'
  ));

create policy tasks_read_own on public.tasks for select to authenticated
  using (exists (
    select 1 from public.drill_members m where m.event_id = tasks.event_id and m.account_id = (select auth.uid())
  ));

create policy tasks_update_referral_officer on public.tasks for update to authenticated
  using (exists (
    select 1 from public.drill_members m
    where m.event_id = tasks.event_id and m.account_id = (select auth.uid()) and m.member_role = 'officer'
  ))
  with check (exists (
    select 1 from public.drill_members m
    where m.event_id = tasks.event_id and m.account_id = (select auth.uid()) and m.member_role = 'officer'
  ));

create policy leases_read_own_drill on public.leases for select to authenticated
  using (exists (
    select 1 from public.drill_members m where m.event_id = leases.event_id and m.account_id = (select auth.uid())
  ));

create policy leases_complete_as_holder on public.leases for update to authenticated
  using (
    completion_report is null
    and starts_at <= statement_timestamp() and expires_at > statement_timestamp()
    and holder_account_id = (select auth.uid())
    and exists (
      select 1 from public.drill_members m
      where m.event_id = leases.event_id and m.account_id = (select auth.uid()) and m.member_role <> 'officer'
    )
  )
  with check (
    completion_report is not null
    and starts_at <= statement_timestamp() and expires_at > statement_timestamp()
    and holder_account_id = (select auth.uid())
    and exists (
      select 1 from public.drill_members m
      where m.event_id = leases.event_id and m.account_id = (select auth.uid()) and m.member_role <> 'officer'
    )
  );

create policy task_contacts_read_authorized on public.task_contacts for select to authenticated
  using (exists (
    select 1 from public.drill_members m
    where m.event_id = task_contacts.event_id and m.account_id = (select auth.uid())
      and (
        m.member_role = 'officer' or (
          exists (
            select 1 from public.leases l
            where l.event_id = task_contacts.event_id and l.task_id = task_contacts.task_id
              and l.holder_account_id = m.account_id and l.completion_report is null
              and l.starts_at <= statement_timestamp() and l.expires_at > statement_timestamp()
          )
          and not exists (
            select 1 from public.leases l
            where l.event_id = task_contacts.event_id and l.task_id = task_contacts.task_id
              and l.completion_report is not null
          )
        )
      )
  ));

create policy household_statements_read_officer on public.household_statements for select to authenticated
  using (exists (
    select 1 from public.drill_members m
    where m.event_id = household_statements.event_id and m.account_id = (select auth.uid()) and m.member_role = 'officer'
  ));

create policy household_statements_adopt_officer on public.household_statements for update to authenticated
  using (not superseded and exists (
    select 1 from public.drill_members m
    where m.event_id = household_statements.event_id and m.account_id = (select auth.uid()) and m.member_role = 'officer'
  ))
  with check (not superseded and exists (
    select 1 from public.drill_members m
    where m.event_id = household_statements.event_id and m.account_id = (select auth.uid()) and m.member_role = 'officer'
  ));

-- Fixture authors classify clearing needs explicitly; the original text is not a status transition.
create view public.household_needs with (security_invoker = true) as
  select h.event_id, h.household_id,
    case
      when bool_or(s.adopted) then max(s.original_text) filter (where s.adopted)
      when bool_or(s.needs_clearing) and bool_or(not s.needs_clearing) then '待確認'
      else (array_agg(s.original_text order by s.observed_at desc, s.statement_id desc))[1]
    end as need_description
  from public.households h
  left join public.household_statements s
    on s.event_id = h.event_id and s.household_id = h.household_id and not s.superseded
  group by h.event_id, h.household_id;

grant select on public.household_needs to authenticated;
