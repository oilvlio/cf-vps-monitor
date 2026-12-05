import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

test('logout only clears the current device and does not rotate the global session version', async () => {
  let rotateCalls = 0;
  const loader = createWorkerLoader({
    db: {
      rotateUserSession: async () => {
        rotateCalls += 1;
        return null;
      },
    },
  });
  const { generateToken } = loader.load('worker/src/auth/jwt.ts');
  const { publicRoutes } = loader.load('worker/src/routes/public.ts');

  const env = { JWT_SECRET: 'audit-synthetic-key-at-least-32-bytes' };
  const token = await generateToken('user-1', 'admin', 3, env);
  const csrf = 'a'.repeat(32);
  const response = await publicRoutes.fetch(new Request('https://test/logout', {
    method: 'POST',
    headers: {
      cookie: `cf_monitor_session=${token}; cf_monitor_csrf=${csrf}`,
      'X-CSRF-Token': csrf,
    },
  }), env);

  assert.equal(response.status, 200);
  assert.equal(rotateCalls, 0, 'logging out one device must not invalidate every session');
  const setCookie = response.headers.get('set-cookie') || '';
  assert.match(setCookie, /cf_monitor_session=;/);
});
