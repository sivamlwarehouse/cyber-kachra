import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

// Default trust rules (identities must be a day old), in-memory store, no admin password.
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.ADMIN_PASSWORD;
delete process.env.VERCEL;
delete process.env.CONTRIBUTOR_TRUST_HOURS;
process.env.NODE_ENV = 'test';
process.env.REPORT_RATE_LIMIT = '1000';
process.env.UPDATE_RATE_LIMIT = '1000';
process.env.REGISTER_RATE_LIMIT = '1000';

let server: Server;
let base = '';

before(async () => {
  const { default: app } = await import('../src/app');
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const photo = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

async function post(path: string, body: unknown = {}) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const token = async () => (await post('/api/contributors')).body.contributor_token as string;

test('the server issues signed identities and rejects anything else', async () => {
  const good = await token();
  assert.match(good, /^c-[0-9a-z]+-[0-9a-f]{12}\.[A-Za-z0-9_-]+$/);

  const report = (contributor_token: unknown) =>
    post('/api/dumps', { lat: 17.5, lng: 78.6, image_url: photo, contributor_token });

  assert.equal((await report(undefined)).status, 401);
  assert.equal((await report('citizen-made-up-by-browser')).status, 401);
  // Legacy client-invented device_hash values are no longer accepted.
  assert.equal((await post('/api/dumps', { lat: 17.5, lng: 78.6, image_url: photo, device_hash: 'citizen-abcdef123' })).status, 401);
  // A forged signature and a swapped id both fail.
  const [id, sig] = good.split('.');
  assert.equal((await report(`${id}.${sig.slice(0, -2)}xx`)).status, 401);
  assert.equal((await report(`c-zzzzzzzz-000000000000.${sig}`)).status, 401);
  assert.equal((await report(good)).body.action, 'created_new');
});

test('three brand-new identities near a site cannot change its state', async () => {
  const owner = await token();
  const created = await post('/api/dumps', { lat: 17.52, lng: 78.62, image_url: photo, contributor_token: owner });
  const id = created.body.dump.id as string;

  for (let i = 0; i < 3; i++) {
    const r = await post(`/api/dumps/${id}/document`, {
      image_url: photo,
      lat: 17.52,
      lng: 78.62,
      contributor_token: await token(),
      vote_type: 'cleaned',
    });
    assert.equal(r.status, 200); // recorded and photographed, but not counted
    assert.match(r.body.message, /starts counting/);
  }
  const dumps = (await (await fetch(base + '/api/dumps')).json()) as any[];
  const site = dumps.find((d) => d.id === id);
  assert.equal(site.status, 'active');
  assert.equal(site.resolved_at, null);
});

test('established identities can verify a cleanup, and the timeline records it', async () => {
  process.env.CONTRIBUTOR_TRUST_HOURS = '0'; // treat identities as established for this test
  try {
    const created = await post('/api/dumps', {
      lat: 17.48,
      lng: 78.58,
      image_url: photo,
      contributor_token: await token(),
      location_source: 'device',
    });
    const id = created.body.dump.id as string;
    for (let i = 0; i < 3; i++) {
      const r = await post(`/api/dumps/${id}/document`, {
        image_url: photo,
        lat: 17.48,
        lng: 78.58,
        contributor_token: await token(),
        vote_type: 'cleaned',
      });
      assert.equal(r.status, 200);
    }
    const dumps = (await (await fetch(base + '/api/dumps')).json()) as any[];
    assert.equal(dumps.find((d) => d.id === id).status, 'resolved');

    const timeline = (await (await fetch(`${base}/api/dumps/${id}/events`)).json()) as any[];
    const types = timeline.map((e) => e.type);
    assert.equal(types[0], 'site_created');
    assert.equal(types.filter((t) => t === 'check_recorded').length, 3);
    assert.ok(types.includes('status_changed'));
    assert.ok(timeline.every((e) => !('actor' in e)), 'the public timeline must not expose contributor ids');
  } finally {
    delete process.env.CONTRIBUTOR_TRUST_HOURS;
  }
});
