-- Lock down row level security.
--
-- The original policies (001) used `using (true)` without a role, which let the public
-- anon key read, write and delete every row. All data access goes through the server API
-- using the service role key, which bypasses RLS, so no policy is needed for it.
-- With RLS enabled and no policies, the anon and authenticated roles get no access.

drop policy if exists "Service role full access on dumps" on public.dumps;
drop policy if exists "Service role full access on citizen_reports" on public.citizen_reports;
drop policy if exists "Service role full access on verification_logs" on public.verification_logs;

alter table public.dumps enable row level security;
alter table public.citizen_reports enable row level security;
alter table public.verification_logs enable row level security;

revoke all on public.dumps from anon, authenticated;
revoke all on public.citizen_reports from anon, authenticated;
revoke all on public.verification_logs from anon, authenticated;
