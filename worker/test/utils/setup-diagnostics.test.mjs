import assert from 'node:assert/strict';

const {
  maskSupabaseProjectRef,
  redactDatabaseSecrets,
} = await import('../../src/utils/setup-diagnostics.ts');

assert.equal(maskSupabaseProjectRef('abcdefghijklmnopqrst'), 'abc***rst');
assert.equal(maskSupabaseProjectRef('abcdef'), 'a***f');
assert.equal(maskSupabaseProjectRef('ab'), '**');
assert.equal(maskSupabaseProjectRef(''), '');

assert.equal(
  redactDatabaseSecrets('connect failed: https://abcdefghijklmnopqrst.supabase.co/rest/v1'),
  'connect failed: https://abc***rst.supabase.co/rest/v1',
);

console.log('setup-diagnostics tests passed');
