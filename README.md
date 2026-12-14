# Cyber-Kachra

Anonymous civic waste tracker for Greater Hyderabad. Citizens photograph and pin illegal garbage;
reports pile up per assembly constituency so MLAs can be held publicly accountable for getting GHMC to act.

Product direction and the full revamp plan live in the team's revamp plan document.
This branch implements **Phase 0 (stabilise)**.

## Run locally

Prerequisites: Node.js 20+.

```bash
npm install
cp .env.example .env.local   # optional locally: without Supabase the app uses an in-memory demo store
npm run dev                  # http://localhost:3000
npm test                     # API, validation and production-safety tests
npm run lint                 # typecheck
```

The in-memory store and demo seed data exist **for local development only**. With `NODE_ENV=production`
or on Vercel, the API refuses to start without Supabase configured instead of silently losing reports.

## Deploy checklist (Vercel + Supabase)

1. Set environment variables in Vercel (see `.env.example`): `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
   `ADMIN_PASSWORD` (long and random), `VITE_TILE_URL` / `VITE_TILE_ATTRIBUTION` (keyed tile provider).
2. Run the migrations against your Supabase project: `npm run db:migrate`
   (needs `SUPABASE_ACCESS_TOKEN` and `SUPABASE_PROJECT_REF`). Migration `004` locks down row level security
   so the public anon key can no longer read or write tables.
3. Deploy, then open `/api/health`. It must return `{"ok":true}`.
4. Submit a test report, then confirm it appears from a different device and after 24 hours.

## Data

Tables: `dumps`, `citizen_reports`, `verification_logs`, `contributors`, `events` (see `supabase/migrations`).
Migration `005` also creates the public `report-photos` Storage bucket. **Apply it before deploying code
that includes it**: reports now store `location_source`, which older databases do not have.

### Contributor identity and trust

Browsers no longer invent their own ids. The server issues a signed contributor token (`POST /api/contributors`)
that the browser sends with every report or check, so identities cannot be forged. A status vote (still there /
cleaned) only counts once the identity is `CONTRIBUTOR_TRUST_HOURS` old (default 24), so three freshly minted
identities cannot resolve a site. This is a speed bump, not proof of personhood; minting identities is rate
limited per network (`REGISTER_RATE_LIMIT`, default 10 per hour). Tokens are signed with a key derived from
`SUPABASE_SERVICE_ROLE_KEY`, or `CONTRIBUTOR_SECRET` if set. Changing that key invalidates existing tokens, and
browsers quietly get a new identity.
GHMC ward/zone boundaries are in `data/*.geojson`; constituency data is in `src/wards_constituencies.ts`
and is **incomplete** (10 of roughly 24 GHMC constituencies, approximate rectangles). Replacing it with
official boundary polygons is Phase 1.

## Known limits (tracked in the revamp plan)

- Rate limiting is in-memory per serverless instance: a speed bump, not a guarantee.
- Status votes are checked for proximity but device ids are still self-issued; reputation-weighted
  verification arrives in Phase 1.
- Photos are still stored as base64 in the `dumps` table; Supabase Storage arrives in Phase 1.
- No Content-Security-Policy yet (map tiles and inline styles need an audited policy).
