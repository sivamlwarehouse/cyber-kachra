import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

// Production with no database configured: must fail loudly, never fall back to private memory.
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.ADMIN_PASSWORD;
process.env.NODE_ENV = 'production';
process.env.CONTRIBUTOR_SECRET = 'production-test-secret';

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

test('without a database, reads fail with a generic 500 instead of serving fake data', async () => {
  const res = await fetch(base + '/api/dumps');
  assert.equal(res.status, 500);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, 'Failed to load dumps');
  assert.ok(!/supabase|SERVICE_ROLE/i.test(body.error), 'must not leak configuration details');
});

test('without a database, writes are refused rather than accepted into memory', async () => {
  const reg = await fetch(base + '/api/contributors', { method: 'POST' });
  const { contributor_token } = (await reg.json()) as { contributor_token: string };
  const res = await fetch(base + '/api/dumps', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      lat: 17.5,
      lng: 78.55,
      image_url: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      contributor_token,
    }),
  });
  assert.equal(res.status, 500);
});

test('health check reports unhealthy so deploy monitors can catch it', async () => {
  assert.equal((await fetch(base + '/api/health')).status, 503);
});
