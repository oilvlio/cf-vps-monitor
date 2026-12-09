import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createTestDatabase, rpc } from '../../../scripts/test-support/postgres.mjs';

const CLIENT = 'smoke-node';
const TASK = 11;
const BASE_MS = Math.floor((Date.now() - 60 * 60 * 1000) / (30 * 60 * 1000)) * 30 * 60 * 1000;
const BASE = new Date(BASE_MS).toISOString();
const END = new Date(BASE_MS + 2 * 60 * 60 * 1000).toISOString();
const LATER = new Date(BASE_MS + 4 * 60 * 60 * 1000).toISOString();

const RPC_ARGS = {
  cfm_insert_monitor_record: {
    input_record: { client: CLIENT, time: BASE, cpu: 1.5, ram: 1024 },
  },
  cfm_insert_ping_snapshot: {
    input_client: CLIENT,
    input_time: BASE,
    input_results: [{ taskId: String(TASK), value: 12 }],
  },

  cfm_build_rollup: { input_family: 'ping', input_now: LATER, input_max_buckets: 4 },

  cfm_recent_records: { input_client: CLIENT, input_limit: 10 },
  cfm_records_range_limited: { input_client: CLIENT, input_start: BASE, input_end: END, input_limit: 10 },
  cfm_records_range_bucketed: {
    input_client: CLIENT, input_start: BASE, input_end: END, input_bucket_sec: 900, input_limit: 10,
  },
  cfm_records_range_aggregated: {
    input_client: CLIENT, input_start: BASE, input_end: END,
    input_bucket_sec: 900, input_limit: 10, input_sample_sec: 120,
  },
  cfm_records_range_aggregated_raw: {
    input_client: CLIENT, input_start: BASE, input_end: END,
    input_bucket_sec: 900, input_limit: 10, input_sample_sec: 120,
  },
  cfm_records_range_paged: {
    input_client: CLIENT, input_start: BASE, input_end: END, input_page: 1, input_limit: 10,
  },
  cfm_records_range_cursor: {
    input_client: CLIENT, input_start: BASE, input_end: END, input_limit: 10,
  },
  cfm_latest_record_times_for_clients: { input_clients: [CLIENT] },
  cfm_load_metric_window_stats: {
    input_clients: [CLIENT], input_start: BASE, input_end: END,
    input_metric: 'cpu', input_threshold: 10,
  },

  cfm_ping_records: { input_client: CLIENT, input_task_id: TASK, input_limit: 10 },
  cfm_ping_records_paged: {
    input_client: CLIENT, input_task_id: TASK, input_page: 1, input_limit: 10,
  },
  cfm_ping_records_cursor: { input_client: CLIENT, input_task_id: TASK, input_limit: 10 },
  cfm_ping_records_for_tasks: { input_client: CLIENT, input_task_ids: [TASK], input_limit: 10 },
  cfm_ping_records_for_tasks_range: {
    input_client: CLIENT, input_task_ids: [TASK], input_start: BASE, input_end: END, input_limit: 10,
  },
  cfm_ping_records_for_tasks_range_bucketed: {
    input_client: CLIENT, input_task_ids: [TASK], input_start: BASE, input_end: END,
    input_bucket_sec: 1800, input_limit: 10,
  },
  cfm_ping_rollup_range: {
    input_client: CLIENT, input_task_ids: [TASK], input_start: BASE, input_end: END,
    input_step_sec: 1800, input_limit: 10,
  },
  cfm_ping_stats_for_tasks_range: {
    input_client: CLIENT, input_task_ids: [TASK], input_start: BASE, input_end: END,
  },
  cfm_ping_stats_from_rollup: {
    input_client: CLIENT, input_task_ids: [TASK], input_start: BASE, input_end: END,
  },
  cfm_home_ping_rows: { input_start: BASE, input_end: END, input_row_limit: 10 },

  cfm_history_maintenance_status: {},
  cfm_history_prune: { input_now: new Date().toISOString() },

  cfm_delete_clients: { input_uuids: ['smoke-missing-client'] },
  cfm_delete_ping_task: { input_id: 999_999 },
  cfm_cleanup_orphan_client_data: {},
};

const HISTORY_RPC_NAME = /^cfm_(?:insert_monitor_record|insert_ping_snapshot|recent_records|records_range_[a-z_]+|latest_record_times_for_clients|load_metric_window_stats|ping_records[a-z_]*|ping_rollup_range|ping_stats_[a-z_]+|build_rollup|home_ping_rows|history_maintenance_status|partition_tree_total_bytes|partition_maintain|cleanup_orphan_client_data|delete_clients|delete_ping_task)$/;

async function workerHistoryRpcs() {
  const source = await readFile(
    new URL('../../src/db/supabase-api/client.ts', import.meta.url),
    'utf8',
  );
  const names = new Set();
  for (const match of source.matchAll(/'((?:cfm_[a-z0-9_]+))'/g)) {
    if (HISTORY_RPC_NAME.test(match[1])) names.add(match[1]);
  }
  return [...names].sort();
}

test('every Worker history RPC executes against a fresh PGlite database', async () => {
  const database = await createTestDatabase();
  try {
    await database.exec(`
      insert into public.clients (uuid, name, token) values ('${CLIENT}', 'Smoke', 'smoke-token');
      insert into public.ping_tasks (id, name, target, clients)
        values (${TASK}, 'smoke', 'example.com', '["${CLIENT}"]');
    `);

    const used = await workerHistoryRpcs();
    const missing = used.filter(name => !Object.hasOwn(RPC_ARGS, name));
    assert.deepEqual(missing, [], `add minimal arguments for new Worker history RPC(s): ${missing.join(', ')}`);

    const failures = [];
    for (const [name, args] of Object.entries(RPC_ARGS)) {
      try {
        await rpc(database, name, args);
      } catch (error) {
        failures.push(`${name}: sqlstate=${error.code ?? 'unknown'} message=${error.message}`);
      }
    }

    assert.deepEqual(failures, [], `history RPC smoke failures:\n${failures.join('\n')}`);
  } finally {
    await database.close();
  }
});
