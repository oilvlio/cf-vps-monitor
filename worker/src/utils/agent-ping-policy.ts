import type { PingTask, PingTaskClientTimeout } from '../db/types';

/** Both transports send the same final per-node task configuration. */
export function agentPingTasksForClient(
  tasks: PingTask[],
  timeouts: PingTaskClientTimeout[],
  uuid: string,
  intervalSec: number,
): PingTask[] {
  const overrides = new Map(timeouts.filter(row => row.client === uuid).map(row => [row.task_id, row.timeout_ms]));
  return tasks.filter(task => task.all_clients || task.clients.includes(uuid)).map(task => ({
    ...task,
    interval_sec: intervalSec,
    timeout_ms: (typeof task.id === 'number' ? overrides.get(task.id) : undefined) ?? task.timeout_ms,
  }));
}

