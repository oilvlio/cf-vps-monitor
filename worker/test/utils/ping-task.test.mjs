import assert from 'node:assert/strict';

const {
  MAX_PING_INTERVAL_SEC,
  MAX_PING_TASKS,
  MIN_PING_INTERVAL_SEC,
  pingTaskLimitError,
  validatePingTaskInput,
} = await import('../../src/utils/ping-task.ts');

const baseTask = {
  name: 'icmp',
  type: 'icmp',
  interval_sec: 120,
  all_clients: true,
};

assert.equal(
  validatePingTaskInput({ ...baseTask, target: 'example.com:80' }).ok,
  false,
);

assert.equal(
  validatePingTaskInput({ ...baseTask, target: 'example.com' }).ok,
  true,
);

assert.equal(
  validatePingTaskInput({ ...baseTask, target: '2606:4700:4700::1111' }).ok,
  true,
);

// 超时：缺省 3000ms，范围 100–5000ms 的整数
{
  const result = validatePingTaskInput({ ...baseTask, target: 'example.com' });
  assert.equal(result.ok, true);
  assert.equal(result.task.timeout_ms, 3000);
  assert.equal(
    validatePingTaskInput({ ...baseTask, target: 'example.com', timeout_ms: 250 }).task.timeout_ms,
    250,
  );
  for (const timeout_ms of [99, 5001, 1.5, 'abc']) {
    assert.equal(
      validatePingTaskInput({ ...baseTask, target: 'example.com', timeout_ms }).ok,
      false,
      `timeout_ms=${timeout_ms} should be rejected`,
    );
  }
}

// 定向任务允许暂不绑定任何服务器
{
  const result = validatePingTaskInput({ ...baseTask, target: 'example.com', all_clients: false, clients: [] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.task.clients, []);
  assert.equal(result.task.all_clients, false);
}

// 按服务器分配：只应用相对 base 的差量
{
  const { planClientPingAssignment } = await import('../../src/utils/ping-task.ts');
  const task = (id, clients, all_clients = false) => ({ id, name: `t${id}`, type: 'icmp', target: 'x.com', interval_sec: 60, clients, all_clients });
  const tasks = [task(1, ['a']), task(2, ['b']), task(3, []), task(4, [], true)];

  // 勾选 3、取消 1；2 不在 base 中，即使 desired 没有它也不会被动到
  let plan = planClientPingAssignment(tasks, 'a', [3], [1]);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.updates, [{ id: 1, clients: [] }, { id: 3, clients: ['a'] }]);

  // 已经在别处加上的分配不会被过期列表移除：1 已含 a、base 里没有 → 不变
  plan = planClientPingAssignment(tasks, 'a', [], []);
  assert.deepEqual(plan, { ok: true, updates: [] });

  // 重复勾选是幂等的
  plan = planClientPingAssignment(tasks, 'a', [1], []);
  assert.deepEqual(plan, { ok: true, updates: [] });

  // 全局任务不能逐台调整
  assert.equal(planClientPingAssignment(tasks, 'a', [4], []).ok, false);
  assert.equal(planClientPingAssignment(tasks, 'a', [], [4]).ok, false);

  // 添加时任务已被删除 → 报错；取消时任务已被删除 → 忽略
  assert.equal(planClientPingAssignment(tasks, 'a', [99], []).ok, false);
  assert.deepEqual(planClientPingAssignment(tasks, 'a', [], [99]), { ok: true, updates: [] });
}

// 检测间隔：越界或非整数必须被校验拒绝，而不是被悄悄改写后通过
{
  for (const interval of [0, 10, 90.5, 'abc', MAX_PING_INTERVAL_SEC + 1]) {
    const result = validatePingTaskInput({ ...baseTask, target: 'example.com', interval_sec: interval });
    assert.equal(result.ok, false, `interval ${interval} must be rejected`);
    assert.ok(result.errors.some(message => message.includes('检测间隔')), String(interval));
  }
  assert.equal(validatePingTaskInput({ ...baseTask, target: 'example.com', interval_sec: MIN_PING_INTERVAL_SEC }).ok, true);
  assert.equal(validatePingTaskInput({ ...baseTask, target: 'example.com', interval_sec: MAX_PING_INTERVAL_SEC }).ok, true);
  const { interval_sec: _unused, ...withoutInterval } = baseTask;
  const omitted = validatePingTaskInput({ ...withoutInterval, target: 'example.com' });
  assert.equal(omitted.ok, true, 'the interval may be omitted');
  assert.equal(omitted.task.interval_sec, 60, 'a missing interval is the stored placeholder');
}

// 任务数量上限：达到上限后拒绝继续新建
{
  assert.equal(pingTaskLimitError(0), null);
  assert.equal(pingTaskLimitError(MAX_PING_TASKS - 1), null);
  assert.equal(typeof pingTaskLimitError(MAX_PING_TASKS), 'string');
  assert.equal(typeof pingTaskLimitError(MAX_PING_TASKS + 5), 'string');
}
