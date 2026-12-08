import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAdminSettings } from '../src/settings/schema.ts';
import { loadTypeScriptFunctions } from '../../scripts/test-support/typescript.mjs';

const MAINTENANCE_CLEANUP_SETTING_KEYS = ['audit_log_preserve_time', 'record_preserve_time'];

test('manual maintenance loads host retention and builds only active families', async () => {
  const url = new URL('../src/routes/admin.ts', import.meta.url);
  for (const [retention, expected] of [['720', ['host', 'ping']], ['168', ['host', 'ping']]]) {
    const calls = [];
    const { runMaintenanceCleanup } = await loadTypeScriptFunctions(url, ['runMaintenanceCleanup'], {
      buildAdminSettings, MAINTENANCE_CLEANUP_SETTING_KEYS,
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
