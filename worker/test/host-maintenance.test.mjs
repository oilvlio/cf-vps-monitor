import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { buildAdminSettings } from '../src/settings/schema.ts';
import { loadTypeScriptFunctions } from '../../scripts/test-support/typescript.mjs';

test('manual maintenance loads host retention and builds only active families', async () => {
  const url = new URL('../src/routes/admin.ts', import.meta.url);
  const source = await readFile(url, 'utf8');
  const keys = [...source.match(/const MAINTENANCE_CLEANUP_SETTING_KEYS = \[([\s\S]*?)\];/)[1]
    .matchAll(/'([^']+)'/g)].map(match => match[1]);
  assert.ok(keys.includes('record_preserve_time'));
  for (const [retention, expected] of [['720', ['host', 'ping']], ['168', ['host', 'ping']]]) {
    const calls = [];
    const { runMaintenanceCleanup } = await loadTypeScriptFunctions(url, ['runMaintenanceCleanup'], {
      buildAdminSettings, MAINTENANCE_CLEANUP_SETTING_KEYS: keys,
      db: {
        getSettingsByKeys: async (_db, requested) => {
          assert.ok(requested.includes('record_preserve_time'));
          return { record_preserve_time: retention };
        },
        buildRollup: async (_db, family) => { calls.push(family); return {}; },
        maintainHistory: async () => ({ pending: 0, locked: false }),
        deleteOldAuditLogs: async () => ({ has_more: false }),
        cleanupOrphanClientData: async () => ({}),
        insertAuditLog: async () => {},
      },
    });
    const result = await runMaintenanceCleanup({}, 'test');
    assert.deepEqual(result.history_maintenance, { pending: 0, locked: false });
    assert.equal(Object.hasOwn(result, 'partitions'), false);
    assert.deepEqual(calls, expected);
  }
});
