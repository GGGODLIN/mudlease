-- A filtered DELETE also needs SELECT on the column identifying the drill.
grant select (event_id) on public.households to service_role;
