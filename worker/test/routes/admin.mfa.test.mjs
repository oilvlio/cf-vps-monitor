import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isMfaStepUpProtectedRequest } from '../../src/auth/mfa-policy.ts';

const adminSource = await readFile(new URL('../../src/routes/admin.ts', import.meta.url), 'utf8');
const indexSource = await readFile(new URL('../../src/index.ts', import.meta.url), 'utf8');
const sessionSource = await readFile(new URL('../../src/auth/session.ts', import.meta.url), 'utf8');

for (const route of [
  "get('/account/mfa'",
  "post('/account/mfa/setup'",
  "post('/account/mfa/enable'",
  "post('/account/mfa/recovery-codes'",
  "post('/account/mfa/disable'",
  "post('/account/mfa/step-up'",
]) {
  assert.ok(adminSource.includes(`adminRoutes.${route}`), `missing MFA route: ${route}`);
}

assert.match(adminSource, /verifyPassword\(/);
assert.match(adminSource, /generateTotpSecret\(/);
assert.match(adminSource, /buildTotpUri\(/);
assert.match(adminSource, /generateRecoveryCodes\(/);
assert.match(adminSource, /db\.enableUserTotp\(/);
assert.match(adminSource, /db\.disableUserTotp\(/);
assert.match(adminSource, /db\.replaceUserRecoveryCodes\(/);
assert.match(adminSource, /setMfaStepUpCookie\(/);
assert.match(indexSource, /isMfaStepUpProtectedRequest\(/);
assert.match(indexSource, /MFA_STEP_UP_REQUIRED/);
assert.match(sessionSource, /cf_monitor_mfa_stepup/);
assert.match(sessionSource, /sameSite:\s*'Strict'/);
assert.match(sessionSource, /maxAge:\s*MFA_STEP_UP_MAX_AGE_SECONDS/);
const usernameRoute = adminSource.slice(adminSource.indexOf("adminRoutes.post('/account/username'"), adminSource.indexOf("adminRoutes.post('/account/chpasswd'"));
const passwordRoute = adminSource.slice(adminSource.indexOf("adminRoutes.post('/account/chpasswd'"), adminSource.indexOf('// ============ 审计日志'));
assert.match(usernameRoute, /setAdminSessionCookie\([^]*?clearMfaStepUpCookie\(/);
assert.match(passwordRoute, /setAdminSessionCookie\([^]*?clearMfaStepUpCookie\(/);
assert.match(passwordRoute, /deleteAdminSessionEdgeCache\(c, userId, user\.session_version\)/);

// Every write owned by the theme routers and system-settings endpoints must
// enter the sensitive-action policy. Adding a route cannot silently omit MFA.
for (const [file, owner, prefix] of [
  ['theme.ts', 'adminThemeRoutes', '/api/admin/themes'],
  ['admin.ts', 'adminRoutes', '/api/admin'],
  ['monitor-compat.ts', 'monitorCompatRoutes', '/api'],
]) {
  const source = await readFile(new URL(`../../src/routes/${file}`, import.meta.url), 'utf8');
  for (const match of source.matchAll(new RegExp(`${owner}\\.(post|put|delete|patch)\\('([^']+)'`, 'g'))) {
    const path = prefix + match[2];
    if (!path.includes('theme') && path !== '/api/admin/settings' && !/^\/api\/admin\/(?:clients\/|ping\/|notification\/|site-logo(?:\/|$)|test\/sendMessage$)/.test(path)) continue;
    assert.equal(isMfaStepUpProtectedRequest(match[1], path.replace(/:(?:short|uuid|id)/g, 'fixture')), true, `${match[1]} ${path}`);
  }
}
const factorHelper = adminSource.slice(adminSource.indexOf('async function verifyUserMfaFactor'), adminSource.indexOf('async function replaceRotatedAdminSession'));
assert.match(factorHelper, /error instanceof AuthConfigurationError[^]*?throw error/);

const setupRoute = adminSource.slice(adminSource.indexOf("adminRoutes.post('/account/mfa/setup'"), adminSource.indexOf("adminRoutes.post('/account/mfa/enable'"));
const enableRoute = adminSource.slice(adminSource.indexOf("adminRoutes.post('/account/mfa/enable'"), adminSource.indexOf("adminRoutes.post('/account/mfa/recovery-codes'"));
assert.match(setupRoute, /loadLoginRateLimitStates\(/);
assert.match(setupRoute, /recordLoginFailure\(/);
assert.match(enableRoute, /loadLoginRateLimitStates\(/);
assert.match(enableRoute, /recordLoginFailure\(/);
