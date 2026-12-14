import type { PingTask } from '../db/types';

/** Both transports send the same final per-node task configuration. */
export function agentPingTasksForClient(
  tasks: PingTask[],
  uuid: string,
  intervalSec: number,
): PingTask[] {
  return tasks.filter(task => task.all_clients || task.clients.includes(uuid)).map(task => ({
    ...task,
    interval_sec: intervalSec,
  }));
}
