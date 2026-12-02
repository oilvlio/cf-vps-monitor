import assert from 'node:assert/strict';

const { shouldCheckAdminSessionOnLoad } = await import('./auth-state.ts');

assert.equal(shouldCheckAdminSessionOnLoad('/'), false);
assert.equal(shouldCheckAdminSessionOnLoad('/instance/server-1'), false);
assert.equal(shouldCheckAdminSessionOnLoad('/admin'), true);
assert.equal(shouldCheckAdminSessionOnLoad('/admin/clients'), true);
assert.equal(shouldCheckAdminSessionOnLoad('/login'), false);
assert.equal(shouldCheckAdminSessionOnLoad('/administrator'), false);

