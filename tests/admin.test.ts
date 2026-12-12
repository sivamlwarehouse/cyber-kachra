import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.VERCEL;
process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'a-long-test-password-123';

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

const login = (password: unknown) =>
  fetch(base + '/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });

test('the old public default password no longer works', async () => {
  assert.equal((await login('cyber-kachra-admin')).status, 401);
});

test('correct password issues a token that unlocks admin data', async () => {
  const res = await login('a-long-test-password-123');
  assert.equal(res.status, 200);
  const { token } = (await res.json()) as { token: string };
  const data = await fetch(base + '/api/admin/data', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(data.status, 200);
  assert.equal((await fetch(base + '/api/admin/data', { headers: { Authorization: 'Bearer nope.nope' } })).status, 401);
});

test('admin dump updates validate their input', async () => {
  const { token } = (await (await login('a-long-test-password-123')).json()) as { token: string };
  const put = (body: unknown) =>
    fetch(base + '/api/admin/dumps/dump-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  assert.equal((await put({ status: 'exploded' })).status, 400);
  assert.equal((await put({ confidence_score: 'high' })).status, 400);
  assert.equal((await put({ confidence_score: 80 })).status, 200);
});

test('login is rate limited after repeated failures', async () => {
  let last = 0;
  for (let i = 0; i < 8; i++) last = (await login('wrong-' + i)).status;
  assert.equal(last, 429);
});
