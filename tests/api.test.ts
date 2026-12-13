import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

// Local, non-production run: in-memory store, no admin password.
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.ADMIN_PASSWORD;
delete process.env.VERCEL;
process.env.NODE_ENV = 'test';
process.env.REPORT_RATE_LIMIT = '1000';
process.env.UPDATE_RATE_LIMIT = '1000';
process.env.REGISTER_RATE_LIMIT = '1000';
// These tests exercise the report flow itself, so identities count immediately.
process.env.CONTRIBUTOR_TRUST_HOURS = '0';

let server: Server;
let base = '';
let device = '';

before(async () => {
  const { default: app } = await import('../src/app');
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  device = await newToken();
});

after(() => {
  server.close();
});

const photo = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
// Open ground in the north-east of the map, away from the seed data.
const LAT = 17.5;
const LNG = 78.55;
async function newToken(): Promise<string> {
  const res = await fetch(base + '/api/contributors', { method: 'POST' });
  assert.equal(res.status, 201);
  return ((await res.json()) as { contributor_token: string }).contributor_token;
}
const metresNorth = (m: number) => LAT + m / 111_320;

async function post(path: string, body: unknown) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const report = (over: Record<string, unknown> = {}) => ({
  lat: LAT,
  lng: LNG,
  image_url: photo,
  contributor_token: device,
  citizen_text: 'test pile',
  ...over,
});

test('health endpoint reports the database is reachable', async () => {
  const res = await fetch(base + '/api/health');
  assert.equal(res.status, 200);
});

test('rejects reports with bad input', async () => {
  assert.equal((await post('/api/dumps', report({ image_url: 'https://evil.example/x.gif' }))).status, 400);
  assert.equal((await post('/api/dumps', report({ contributor_token: 'x' }))).status, 401);
  assert.equal((await post('/api/dumps', report({ lat: 'north' }))).status, 400);
  assert.equal((await post('/api/dumps', report({ severity: 'huge' }))).status, 400);
  assert.equal((await post('/api/dumps', report({ lat: 10, lng: 10 }))).status, 400);
});

test('new report, soft catch, "same site" merge and "different site" all work', async () => {
  const first = await post('/api/dumps', report());
  assert.equal(first.status, 200);
  assert.equal(first.body.action, 'created_new');
  const id = first.body.dump.id as string;

  // 55 m away: the server asks whether it is the same site.
  const near = await post('/api/dumps', report({ lat: metresNorth(55), contributor_token: await newToken() }));
  assert.equal(near.body.action, 'soft_catch_prompt');
  assert.equal(near.body.existing_dump.id, id);

  // Answering "yes" must merge. This used to loop forever.
  const merged = await post(
    '/api/dumps',
    report({ lat: metresNorth(55), merge_into: id }),
  );
  assert.equal(merged.status, 200);
  assert.equal(merged.body.action, 'merged_silently');
  assert.equal(merged.body.dump.id, id);
  assert.equal(merged.body.dump.photos.length, 2);

  // "No, different site" creates a new one.
  const separate = await post(
    '/api/dumps',
    report({ lat: metresNorth(55), contributor_token: await newToken(), force_new: true }),
  );
  assert.equal(separate.body.action, 'created_new');
  assert.notEqual(separate.body.dump.id, id);
});

test('merge_into refuses a site that is too far away', async () => {
  const first = await post('/api/dumps', report({ lat: 17.53, lng: 78.58 }));
  const id = first.body.dump.id as string;
  const far = await post('/api/dumps', report({ lat: 17.54, lng: 78.58, merge_into: id }));
  assert.equal(far.status, 400);
});

test('status votes need GPS close to the site; far-away votes are rejected', async () => {
  const created = await post('/api/dumps', report({ lat: 17.45, lng: 78.58 }));
  const id = created.body.dump.id as string;
  const doc = (lat: number, vote_type: string | null, hash = device) =>
    post(`/api/dumps/${id}/document`, { image_url: photo, lat, lng: 78.58, contributor_token: hash, vote_type });

  assert.equal((await doc(17.46, 'cleaned')).status, 400); // ~1.1 km
  assert.equal((await doc(17.4529, 'cleaned')).status, 400); // ~320 m: too far for a status vote
  assert.equal((await doc(17.4529, null)).status, 200); // photo only is allowed from further out
  assert.equal((await doc(17.4505, 'cleaned')).status, 200); // ~55 m
});

test('three fake device ids from far away cannot resolve a site', async () => {
  const created = await post('/api/dumps', report({ lat: 17.56, lng: 78.5 }));
  const id = created.body.dump.id as string;
  for (const n of [1, 2, 3]) {
    const r = await post(`/api/dumps/${id}/document`, {
      image_url: photo,
      lat: 17.3,
      lng: 78.3,
      contributor_token: await newToken(),
      vote_type: 'cleaned',
    });
    assert.equal(r.status, 400);
  }
  const dumps = (await (await fetch(base + '/api/dumps')).json()) as any[];
  assert.equal(dumps.find((d) => d.id === id).status, 'active');
});

test('the old unauthenticated vote endpoint is gone', async () => {
  const res = await post('/api/dumps/dump-1/vote', { vote_type: 'cleaned', contributor_token: device });
  assert.equal(res.status, 404);
});

test('admin is disabled when no password is configured, and data stays protected', async () => {
  assert.equal((await post('/api/admin/login', { password: 'cyber-kachra-admin' })).status, 503);
  assert.equal((await fetch(base + '/api/admin/data')).status, 401);
});

test('malformed JSON gets a clean 400', async () => {
  const res = await fetch(base + '/api/dumps', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  });
  assert.equal(res.status, 400);
});

test('security headers are set and the framework is not advertised', async () => {
  const res = await fetch(base + '/api/wards');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-powered-by'), null);
});
