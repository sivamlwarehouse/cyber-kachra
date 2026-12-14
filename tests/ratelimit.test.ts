import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.VERCEL;
process.env.NODE_ENV = 'test';
process.env.REGISTER_RATE_LIMIT = '2';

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

test('minting identities is rate limited per network', async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 3; i++) statuses.push((await fetch(base + '/api/contributors', { method: 'POST' })).status);
  assert.deepEqual(statuses, [201, 201, 429]);
});
