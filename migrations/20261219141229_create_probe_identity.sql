create table public.probe_identity (
  owner_id text primary key,
  label text not null check (label in ('A', 'B'))
);

grant select on public.probe_identity to authenticated;
grant insert on public.probe_identity to service_role;
alter table public.probe_identity enable row level security;

create policy probe_identity_read_own on public.probe_identity
  for select to authenticated
  using (owner_id = (select auth.uid()));
