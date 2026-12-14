-- Phase 1 foundations: contributor identities, append-only event log, photo storage.

-- Server-issued pseudonymous identities (the signed token itself is never stored).
create table if not exists public.contributors (
  id text primary key,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

-- Append-only log of everything that happens to a site. Powers the public timeline and metrics.
create table if not exists public.events (
  id text primary key,
  type text not null,
  entity text not null,
  entity_id text not null,
  actor text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_events_entity on public.events(entity, entity_id, created_at);
create index if not exists idx_events_type_created on public.events(type, created_at);

-- Whether the report pin came from the device GPS or was placed by hand.
alter table public.citizen_reports
  add column if not exists location_source text not null default 'manual';

alter table public.contributors enable row level security;
alter table public.events enable row level security;
revoke all on public.contributors from anon, authenticated;
revoke all on public.events from anon, authenticated;

-- Photos live in Storage instead of base64 inside table rows. Public read (they are public
-- evidence); writes only happen through the server with the service role.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('report-photos', 'report-photos', true, 524288, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;
