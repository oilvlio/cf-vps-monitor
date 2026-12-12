import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Activity, Globe, Grip, ListChecks, Pencil, Plus, Save, Search, Server, Trash2, Unlink } from 'lucide-react';
import { toast } from 'sonner';
import Loading from '../../components/Loading';
import { useApi } from '../../contexts/AuthContext';
import { useAdminAction } from '../../hooks/useAdminAction';
import { sortClientsByAdminOrder } from '../../utils/adminNodeOrder';
import { lockXClampYToBounds, type DragBounds } from '../../utils/dragModifiers';
import {
  Badge as SaBadge,
  Button as SaButton,
  Card as SaCard,
  ConfirmDialog,
  Checkbox as SaCheckbox,
  Dialog as MinimalDialog,
  FormInput,
  FormSelect,
  InfoTip,
  Notice,
  Segmented,
  StatGrid,
  Switch as SaSwitch,
} from '../../components/ui/minimal';

interface PingTask {
  id: number;
  name: string;
  clients: string[];
  all_clients: boolean;
  type: 'icmp' | 'tcp' | 'http' | string;
  target: string;
  interval_sec: number;
  timeout_ms: number;
  client_timeouts?: Record<string, number>;
  sort_order?: number;
}

const DEFAULT_PING_TIMEOUT_MS = 3000;
const MIN_PING_TIMEOUT_MS = 100;
const MAX_PING_TIMEOUT_MS = 5000;

function readTimeoutInput(value: unknown): number | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const timeout = Number(text);
  return Number.isInteger(timeout) && timeout >= MIN_PING_TIMEOUT_MS && timeout <= MAX_PING_TIMEOUT_MS
    ? timeout
    : Number.NaN;
}

interface ClientLite {
  uuid: string;
  name: string;
  group?: string;
  region?: string;
  sort_order?: number;
}

type TaskScopeFilter = 'all' | 'global' | 'selected' | 'unbound';
type TaskViewMode = 'task' | 'server';

function isUnboundTask(task: PingTask) {
  return !task.all_clients && !task.clients?.length;
}

function getTaskScopeLabel(task: PingTask, clients: ClientLite[]) {
  if (task.all_clients) return '所有服务器';
  if (!task.clients?.length) return '未绑定服务器';

  return task.clients
    .map((uuid) => clients.find((client) => client.uuid === uuid)?.name || uuid)
    .join(', ');
}

function TaskDialog({
  open,
  onOpenChange,
  clients,
  editingTask,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clients: ClientLite[];
  editingTask: PingTask | null;
  onSaved: (task?: PingTask) => void;
}) {
  const apiFetch = useApi();
  const [saving, setSaving] = useState(false);
  const [formData, setFormData] = useState<Record<string, unknown>>({});
  const [clientTimeouts, setClientTimeouts] = useState<Record<string, string>>({});
  const [globalTimeoutsOpen, setGlobalTimeoutsOpen] = useState(false);

  useEffect(() => {
    if (!open) return;

    if (editingTask) {
      setFormData({
        name: editingTask.name,
        type: editingTask.type,
        target: editingTask.target,
        timeout_ms: String(editingTask.timeout_ms ?? DEFAULT_PING_TIMEOUT_MS),
        clients: editingTask.clients || [],
        all_clients: editingTask.all_clients,
      });
      const initialOverrides: Record<string, string> = {};
      for (const [uuid, ms] of Object.entries(editingTask.client_timeouts ?? {})) {
        if (typeof ms === 'number' && Number.isFinite(ms)) {
          initialOverrides[uuid] = String(ms);
        }
      }
      setClientTimeouts(initialOverrides);
      setGlobalTimeoutsOpen(Object.keys(initialOverrides).length > 0);
      return;
    }

    setFormData({
      name: '',
      type: 'icmp',
      target: '',
      timeout_ms: String(DEFAULT_PING_TIMEOUT_MS),
      clients: [],
      all_clients: true,
    });
    setClientTimeouts({});
    setGlobalTimeoutsOpen(false);
  }, [open, editingTask]);

  const selectedClients = (formData.clients as string[] | undefined) || [];
  const allClients = Boolean(formData.all_clients);

  const toggleClient = (uuid: string) => {
    if (selectedClients.includes(uuid)) {
      setFormData((prev) => ({ ...prev, clients: selectedClients.filter((id) => id !== uuid) }));
      return;
    }
    setFormData((prev) => ({ ...prev, clients: [...selectedClients, uuid] }));
  };

  const handleSave = async () => {
    const name = String(formData.name || '').trim();
    const target = String(formData.target || '').trim();

    if (!name) {
      toast.error('请输入任务名称');
      return;
    }

    if (!target) {
      toast.error('请输入目标地址');
      return;
    }

    const timeoutMs = readTimeoutInput(formData.timeout_ms ?? DEFAULT_PING_TIMEOUT_MS);
    if (timeoutMs === null || Number.isNaN(timeoutMs)) {
      toast.error(`探测超时必须是 ${MIN_PING_TIMEOUT_MS} 到 ${MAX_PING_TIMEOUT_MS} 毫秒之间的整数`);
      return;
    }

    const activeClientIds = allClients ? clients.map((c) => c.uuid) : selectedClients;
    const nextClientTimeouts: Record<string, number | null> = {};
    for (const uuid of activeClientIds) {
      const parsed = readTimeoutInput(clientTimeouts[uuid] ?? '');
      if (Number.isNaN(parsed)) {
        const clientName = clients.find((c) => c.uuid === uuid)?.name || uuid;
        toast.error(`「${clientName}」的超时必须是 ${MIN_PING_TIMEOUT_MS} 到 ${MAX_PING_TIMEOUT_MS} 毫秒之间的整数`);
        return;
      }
      if (parsed !== null) {
        nextClientTimeouts[uuid] = parsed;
      } else if (editingTask?.client_timeouts?.[uuid] !== undefined) {
        nextClientTimeouts[uuid] = null;
      }
    }
    if (!allClients && editingTask?.client_timeouts) {
      for (const uuid of Object.keys(editingTask.client_timeouts)) {
        if (!selectedClients.includes(uuid)) {
          nextClientTimeouts[uuid] = null;
        }
      }
    }

    setSaving(true);

    const payload = {
      name,
      type: String(formData.type || 'icmp'),
      target,
      timeout_ms: timeoutMs,
      clients: allClients ? [] : selectedClients,
      all_clients: allClients,
      client_timeouts: nextClientTimeouts,
    };

    try {
      const result = editingTask
        ? await apiFetch('/admin/ping/edit', {
          method: 'POST',
          body: JSON.stringify({ id: editingTask.id, ...payload }),
        })
        : await apiFetch('/admin/ping/add', {
          method: 'POST',
          body: JSON.stringify(payload),
        });

      if (result.success) {
        toast.success(editingTask ? '编辑成功' : '添加成功');
        onOpenChange(false);
        onSaved(result.task);
      } else {
        toast.error(result.error || '保存失败');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <MinimalDialog
      open={open}
      onOpenChange={onOpenChange}
      title={editingTask ? '编辑探测任务' : '添加探测任务'}
      size="lg"
      footer={(
        <>
          <SaButton variant="outline" onClick={() => onOpenChange(false)}>取消</SaButton>
          <SaButton onClick={handleSave} disabled={saving}>{saving ? '保存中...' : '保存'}</SaButton>
        </>
      )}
    >
      <div className="sa-form-grid">
        <FormInput label="名称" value={String(formData.name || '')} onChange={(value) => setFormData({ ...formData, name: value })} />
        <FormSelect
          label="类型"
          value={String(formData.type || 'icmp')}
          onChange={(value) => setFormData({ ...formData, type: value })}
          options={[{ value: 'icmp', label: 'ICMP Ping' }, { value: 'tcp', label: 'TCP Ping' }, { value: 'http', label: 'HTTP Ping' }]}
        />
        <div className="sa-form-span">
          <FormInput
            label="目标地址"
            value={String(formData.target || '')}
            onChange={(value) => setFormData({ ...formData, target: value })}
            hint="ICMP 示例 1.1.1.1；TCP 示例 1.1.1.1:443；HTTP 示例 https://example.com"
          />
        </div>
        <FormInput
          label="探测超时 (ms)"
          type="number"
          min={MIN_PING_TIMEOUT_MS}
          max={MAX_PING_TIMEOUT_MS}
          value={String(formData.timeout_ms ?? DEFAULT_PING_TIMEOUT_MS)}
          onChange={(value) => setFormData({ ...formData, timeout_ms: value })}
          hint={`${MIN_PING_TIMEOUT_MS}–${MAX_PING_TIMEOUT_MS} ms；超过即按丢包记录，默认 ${DEFAULT_PING_TIMEOUT_MS}`}
          tip="这是任务的默认超时；也可在下方按服务器单独覆写，或在「服务器视图 → 分配任务」中调整。"
        />
      </div>

      <div className="sa-box">
        <div className="sa-box-head">
          <div className="sa-box-title">
            应用范围
            <InfoTip text="可应用到所有服务器、绑定到指定服务器，也可暂不分配，稍后在「服务器视图」里按服务器勾选。" />
          </div>
          <label className="sa-pick-toggle is-on">
            所有服务器
            <SaSwitch checked={allClients} onCheckedChange={(value) => setFormData({ ...formData, all_clients: value })} aria-label="所有服务器" />
          </label>
        </div>

        <div className="sa-chip-list">
          <SaBadge variant={allClients ? 'success' : 'secondary'}>{allClients ? '全局任务' : '定向任务'}</SaBadge>
          {!allClients && (
            <SaBadge variant={selectedClients.length > 0 ? 'info' : 'warning'}>已选服务器 {selectedClients.length}</SaBadge>
          )}
        </div>

        {!allClients && selectedClients.length === 0 && (
          <Notice tone="warning">未选择服务器：任务会先保存，但暂不在任何服务器上运行。</Notice>
        )}

        {allClients && clients.length > 0 && (
          <div style={{ marginTop: 8 }}>
            <SaButton
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setGlobalTimeoutsOpen((v) => !v)}
            >
              {globalTimeoutsOpen ? '收起单机超时覆写' : `单机超时覆写（${Object.values(clientTimeouts).filter((v) => v.trim() !== '').length} 台已设置）`}
            </SaButton>
            {globalTimeoutsOpen && (
              <div className="sa-pick-grid" style={{ marginTop: 8 }}>
                {clients.map((client) => (
                  <div key={client.uuid} className="sa-pick is-selected" style={{ cursor: 'default' }}>
                    <span className="sa-pick-main">
                      <span className="sa-pick-title"><span className="sa-ellipsis">{client.name}</span></span>
                      <span className="sa-pick-sub">{(client.group || '未分组') + (client.region ? ` / ${client.region}` : '')}</span>
                    </span>
                    <label
                      className="sa-pick-toggle admin-ping-timeout"
                      title={`留空使用任务默认值 ${formData.timeout_ms || DEFAULT_PING_TIMEOUT_MS} ms`}
                    >
                      超时
                      <input
                        className="sa-input admin-ping-timeout-input"
                        type="number"
                        min={MIN_PING_TIMEOUT_MS}
                        max={MAX_PING_TIMEOUT_MS}
                        step={100}
                        placeholder={String(formData.timeout_ms || DEFAULT_PING_TIMEOUT_MS)}
                        value={clientTimeouts[client.uuid] ?? ''}
                        onChange={(event) => setClientTimeouts((prev) => ({ ...prev, [client.uuid]: event.target.value }))}
                        aria-label={`${client.name} 的探测超时（毫秒）`}
                      />
                      ms
                    </label>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {!allClients && (
          <div className="sa-pick-grid">
            {clients.map((client) => {
              const selected = selectedClients.includes(client.uuid);
              return (
                <div
                  key={client.uuid}
                  className={`sa-pick${selected ? ' is-selected' : ''}`}
                  onClick={() => toggleClient(client.uuid)}
                >
                  <span onClick={(event) => event.stopPropagation()}>
                    <SaCheckbox checked={selected} onCheckedChange={() => toggleClient(client.uuid)} aria-label={`选择 ${client.name}`} />
                  </span>
                  <span className="sa-pick-main">
                    <span className="sa-pick-title"><span className="sa-ellipsis">{client.name}</span></span>
                    <span className="sa-pick-sub">{(client.group || '未分组') + (client.region ? ` / ${client.region}` : '')}</span>
                  </span>
                  {selected && (
                    <label
                      className="sa-pick-toggle admin-ping-timeout"
                      title={`留空使用任务默认值 ${formData.timeout_ms || DEFAULT_PING_TIMEOUT_MS} ms`}
                      onClick={(event) => event.stopPropagation()}
                    >
                      超时
                      <input
                        className="sa-input admin-ping-timeout-input"
                        type="number"
                        min={MIN_PING_TIMEOUT_MS}
                        max={MAX_PING_TIMEOUT_MS}
                        step={100}
                        placeholder={String(formData.timeout_ms || DEFAULT_PING_TIMEOUT_MS)}
                        value={clientTimeouts[client.uuid] ?? ''}
                        onChange={(event) => setClientTimeouts((prev) => ({ ...prev, [client.uuid]: event.target.value }))}
                        aria-label={`${client.name} 的探测超时（毫秒）`}
                      />
                      ms
                    </label>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </MinimalDialog>
  );
}

function NodeTasksDialog({
  client,
  tasks,
  onClose,
  onSaved,
}: {
  client: ClientLite | null;
  tasks: PingTask[];
  onClose: () => void;
  onSaved: (updated: PingTask[]) => void;
}) {
  const apiFetch = useApi();
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  const [chosen, setChosen] = useState<number[]>([]);
  const [base, setBase] = useState<number[]>([]);
  const [timeouts, setTimeouts] = useState<Record<number, string>>({});
  const [initialTimeouts, setInitialTimeouts] = useState<Record<number, number | null>>({});
  const [homeTaskId, setHomeTaskId] = useState<number | null>(null);
  const [initialHomeTaskId, setInitialHomeTaskId] = useState<number | null>(null);
  const [homeLoaded, setHomeLoaded] = useState(false);
  const [homeError, setHomeError] = useState('');
  const clientUuid = client?.uuid ?? null;

  useEffect(() => {
    if (!clientUuid) return;
    const initial = tasks
      .filter((task) => !task.all_clients && task.clients?.includes(clientUuid))
      .map((task) => task.id);
    const overrides: Record<number, number | null> = {};
    const inputs: Record<number, string> = {};
    for (const task of tasks) {
      const override = task.client_timeouts?.[clientUuid] ?? null;
      overrides[task.id] = override;
      inputs[task.id] = override === null ? '' : String(override);
    }
    setBase(initial);
    setChosen(initial);
    setInitialTimeouts(overrides);
    setTimeouts(inputs);
    setSearch('');
  }, [clientUuid]);

  useEffect(() => {
    if (!clientUuid) return undefined;
    let cancelled = false;
    setHomeTaskId(null);
    setInitialHomeTaskId(null);
    setHomeLoaded(false);
    setHomeError('');
    apiFetch('/admin/home-ping')
      .then((result: { assignments?: Record<string, unknown> }) => {
        if (cancelled) return;
        const raw = Number(result?.assignments?.[clientUuid]);
        const current = Number.isInteger(raw) && raw > 0 ? raw : null;
        setHomeTaskId(current);
        setInitialHomeTaskId(current);
        setHomeLoaded(true);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setHomeError(error instanceof Error && error.message ? error.message : '读取首页探测点失败');
      });
    return () => { cancelled = true; };
  }, [apiFetch, clientUuid]);

  const visibleTasks = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return tasks;
    return tasks.filter((task) => [task.name, task.type].join(' ').toLowerCase().includes(query));
  }, [tasks, search]);

  const selectableVisible = visibleTasks.filter((task) => !task.all_clients);
  const globalCount = tasks.filter((task) => task.all_clients).length;
  const assignChanged = chosen.filter((id) => !base.includes(id)).length + base.filter((id) => !chosen.includes(id)).length;
  const isTaskSelected = (task: PingTask) => task.all_clients || chosen.includes(task.id);
  const timeoutChangedTasks = tasks.filter((task) => {
    if (!isTaskSelected(task)) return false;
    const parsed = readTimeoutInput(timeouts[task.id] ?? '');
    const initialValue = initialTimeouts[task.id] ?? null;
    return Number.isNaN(parsed) || parsed !== initialValue;
  });
  const timeoutChanged = timeoutChangedTasks.length;
  const effectiveHomeId = homeTaskId !== null && tasks.some((task) => task.id === homeTaskId && isTaskSelected(task))
    ? homeTaskId
    : null;
  const homeChanged = homeLoaded && effectiveHomeId !== initialHomeTaskId;
  const changed = assignChanged + timeoutChanged + (homeChanged ? 1 : 0);

  const toggle = (id: number) => {
    setChosen((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  };

  const toggleHome = (id: number, on: boolean) => {
    setHomeTaskId(on ? id : null);
  };

  const setVisible = (on: boolean) => {
    const ids = new Set(selectableVisible.map((task) => task.id));
    setChosen((current) => on
      ? [...new Set([...current, ...ids])]
      : current.filter((id) => !ids.has(id)));
  };

  const handleSave = async () => {
    if (!client) return;
    if (changed === 0) {
      onClose();
      return;
    }

    const timeoutUpdates: Array<{ task_id: number; timeout_ms: number | null }> = [];
    const nextInitialTimeouts = { ...initialTimeouts };
    for (const task of tasks) {
      if (!isTaskSelected(task)) continue;
      const parsed = readTimeoutInput(timeouts[task.id] ?? '');
      if (Number.isNaN(parsed)) {
        toast.error(`「${task.name}」的超时必须是 ${MIN_PING_TIMEOUT_MS} 到 ${MAX_PING_TIMEOUT_MS} 毫秒之间的整数`);
        return;
      }
      const initialValue = initialTimeouts[task.id] ?? null;
      if (parsed !== initialValue) {
        timeoutUpdates.push({ task_id: task.id, timeout_ms: parsed });
        nextInitialTimeouts[task.id] = parsed;
      }
    }

    setSaving(true);
    try {
      let updatedTasks: PingTask[] = [];
      if (assignChanged > 0 || timeoutUpdates.length > 0) {
        const result = await apiFetch('/admin/ping/assign', {
          method: 'POST',
          body: JSON.stringify({ client: client.uuid, tasks: chosen, base, timeouts: timeoutUpdates }),
        });
        if (!result.success) {
          toast.error(result.error || '保存失败');
          return;
        }
        updatedTasks = Array.isArray(result.tasks) ? result.tasks : [];
        onSaved(updatedTasks);
        setBase(chosen);
        setInitialTimeouts(nextInitialTimeouts);
      }

      if (homeChanged) {
        try {
          await apiFetch('/admin/clients/' + client.uuid + '/home-ping', {
            method: 'POST',
            body: JSON.stringify({ task_id: effectiveHomeId }),
          });
        } catch (error) {
          toast.error(error instanceof Error ? `监控任务已保存，但首页显示设置失败：${error.message}` : '监控任务已保存，但首页显示设置失败');
          return;
        }
      }
      toast.success('监控任务已更新');
      onClose();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <MinimalDialog
      open={Boolean(client)}
      onOpenChange={(open) => !open && onClose()}
      title="分配监控任务"
      description={client?.name}
      size="md"
      footer={(
        <>
          <span className="sa-muted sa-modal-footer-start">{changed > 0 ? `待保存 ${changed} 项改动` : '未作改动'}</span>
          <SaButton variant="outline" onClick={onClose}>取消</SaButton>
          <SaButton onClick={handleSave} disabled={saving || changed === 0}>{saving ? '保存中...' : '保存'}</SaButton>
        </>
      )}
    >
      <div className="sa-dialog-search">
        <div className="sa-search">
          <Search size={14} aria-hidden="true" />
          <input
            className="sa-input"
            placeholder="搜索任务"
            aria-label="搜索任务"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <SaButton variant="outline" size="sm" onClick={() => setVisible(true)} disabled={selectableVisible.length === 0}>全选</SaButton>
        <SaButton variant="outline" size="sm" onClick={() => setVisible(false)} disabled={selectableVisible.length === 0}>清空</SaButton>
      </div>

      {homeError && <Notice tone="warning">{homeError}</Notice>}

      <div className="sa-pick-head">
        任务
        <InfoTip text={`勾选任务后，可在该任务右侧打开「首页显示」：首页节点卡片上的延迟 / 丢包色块只读这一个任务。${globalCount > 0 ? '「全局」任务跟随所有服务器，不能在这里逐台取消；如需只在部分服务器运行，请在任务里关闭「所有服务器」。' : ''}`} />
      </div>

      <div className="sa-pick-list sa-scroll-list">
        {tasks.length === 0 ? (
          <div className="sa-empty-block">暂无探测任务，请先添加任务</div>
        ) : visibleTasks.length === 0 ? (
          <div className="sa-empty-block">没有匹配的任务</div>
        ) : visibleTasks.map((task) => {
          const isGlobal = task.all_clients;
          const selected = isGlobal || chosen.includes(task.id);
          return (
            <div
              key={task.id}
              className={`sa-pick${selected ? ' is-selected' : ''}${isGlobal ? ' is-disabled' : ''}`}
              onClick={() => { if (!isGlobal) toggle(task.id); }}
            >
              <span onClick={(event) => event.stopPropagation()}>
                <SaCheckbox
                  checked={selected}
                  disabled={isGlobal}
                  onCheckedChange={() => { if (!isGlobal) toggle(task.id); }}
                  aria-label={`选择 ${task.name}`}
                />
              </span>
              <span className="sa-pick-main">
                <span className="sa-pick-title">
                  <span className="sa-ellipsis">{task.name}</span>
                  <SaBadge variant="outline">{task.type.toUpperCase()}</SaBadge>
                  {isGlobal && <SaBadge variant="success">全局</SaBadge>}
                </span>
              </span>
              {selected && (
                <label
                  className="sa-pick-toggle admin-ping-timeout"
                  title={`留空使用任务默认值 ${task.timeout_ms || DEFAULT_PING_TIMEOUT_MS} ms；超过该值按丢包记录`}
                  onClick={(event) => event.stopPropagation()}
                >
                  超时
                  <input
                    className="sa-input admin-ping-timeout-input"
                    type="number"
                    min={MIN_PING_TIMEOUT_MS}
                    max={MAX_PING_TIMEOUT_MS}
                    step={100}
                    placeholder={String(task.timeout_ms || DEFAULT_PING_TIMEOUT_MS)}
                    value={timeouts[task.id] ?? ''}
                    onChange={(event) => setTimeouts((prev) => ({ ...prev, [task.id]: event.target.value }))}
                    aria-label={`${task.name} 的探测超时（毫秒）`}
                  />
                  ms
                </label>
              )}
              {selected && (
                <label
                  className={`sa-pick-toggle admin-ping-home-toggle${effectiveHomeId === task.id ? ' is-on' : ''}`}
                  title="首页节点卡片的延迟 / 丢包色块读取这个任务，每台服务器只能选一个"
                  onClick={(event) => event.stopPropagation()}
                >
                  首页显示
                  <SaSwitch
                    checked={effectiveHomeId === task.id}
                    disabled={!homeLoaded}
                    onCheckedChange={(on) => toggleHome(task.id, on)}
                    aria-label={`首页显示 ${task.name}`}
                  />
                </label>
              )}
            </div>
          );
        })}
      </div>
    </MinimalDialog>
  );
}

function resolveProbeIntervalSec(policyResp: unknown): number | null {
  if (!policyResp || typeof policyResp !== 'object') return null;
  const obj = policyResp as Record<string, unknown>;
  const effective = obj.effective as Record<string, unknown> | undefined;
  const patch = obj.patch as Record<string, unknown> | undefined;
  const raw = Number(effective?.['ping.intervalSec'] ?? patch?.['ping.intervalSec']);
  if (!Number.isFinite(raw)) return 120;
  return Math.min(3600, Math.max(60, Math.trunc(raw)));
}

function TaskRow({
  task,
  clients,
  boundNames,
  onEdit,
  onDelete,
  dragDisabled,
}: {
  task: PingTask;
  clients: ClientLite[];
  boundNames: string;
  onEdit: (task: PingTask) => void;
  onDelete: (task: PingTask) => void;
  dragDisabled: boolean;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: task.id, disabled: dragDisabled });

  const rowStyle = {
    transform: CSS.Transform.toString(transform),
    transition,
    position: 'relative',
    zIndex: isDragging ? 2 : undefined,
  } as CSSProperties;

  const scopeTitle = task.all_clients ? '默认应用到全部服务器' : (boundNames || '未分配服务器，暂不运行');

  return (
    <tr ref={setNodeRef} style={rowStyle} className={`sa-tr admin-ping-task-row${isDragging ? ' is-dragging' : ''}`}>
      <td className="sa-td-narrow">
        <button
          type="button"
          className="admin-row-drag-handle"
          title={dragDisabled ? '清除搜索 / 范围筛选后可拖拽排序' : '拖拽排序'}
          aria-label={`拖拽排序 ${task.name}`}
          disabled={dragDisabled}
          {...attributes}
          {...listeners}
        >
          <Grip size={15} />
        </button>
      </td>
      <td className="sa-td-name">
        <span className="sa-ellipsis admin-ping-task-name" title={task.name}>{task.name}</span>
        <span className="admin-ping-mobile-meta">
          <span className="sa-mono">{task.target}</span>
          <span>{task.all_clients ? '所有服务器' : isUnboundTask(task) ? '未分配服务器' : `${task.clients?.length || 0} 台 · ${boundNames}`}</span>
        </span>
      </td>
      <td><SaBadge variant="secondary">{task.type.toUpperCase()}</SaBadge></td>
      <td><span className="sa-mono sa-ellipsis admin-ping-target" title={task.target}>{task.target}</span></td>
      <td className="sa-col-md">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span className="sa-muted">{task.timeout_ms ? `${task.timeout_ms} ms` : '-'}</span>
          {(() => {
            const entries = Object.entries(task.client_timeouts ?? {});
            if (entries.length === 0) return null;
            const tip = entries
              .map(([uuid, ms]) => `${clients.find((c) => c.uuid === uuid)?.name || uuid}: ${ms} ms`)
              .join('；');
            return <SaBadge variant="info" title={tip}>{entries.length} 台覆写</SaBadge>;
          })()}
        </span>
      </td>
      <td>
        <span className="sa-scope-cell" title={scopeTitle}>
          {task.all_clients ? (
            <SaBadge variant="secondary">所有服务器</SaBadge>
          ) : isUnboundTask(task) ? (
            <SaBadge variant="warning">未分配</SaBadge>
          ) : (
            <>
              <SaBadge variant="outline">{task.clients?.length || 0} 台</SaBadge>
              <span className="sa-ellipsis sa-muted admin-ping-task-scope">{boundNames}</span>
            </>
          )}
        </span>
      </td>
      <td className="sa-td-actions">
        <span className="admin-row-actions">
          <button type="button" className="admin-icon-button admin-row-action" aria-label={`编辑 ${task.name}`} title="编辑" onClick={() => onEdit(task)}>
            <Pencil size={14} />
          </button>
          <button type="button" className="admin-icon-button admin-row-action admin-row-action-danger" aria-label={`删除 ${task.name}`} title="删除" onClick={() => onDelete(task)}>
            <Trash2 size={14} />
          </button>
        </span>
      </td>
    </tr>
  );
}

export default function AdminPingTasks() {
  const apiFetch = useApi();
  const { run: runAction, pendingActions } = useAdminAction();
  const [tasks, setTasks] = useState<PingTask[]>([]);
  const [clients, setClients] = useState<ClientLite[]>([]);
  const [clientsLoaded, setClientsLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [modal, setModal] = useState<
    | { type: 'task'; task: PingTask | null }
    | { type: 'delete'; task: PingTask }
    | { type: 'assign'; client: ClientLite }
    | null
  >(null);
  const [viewMode, setViewMode] = useState<TaskViewMode>('task');
  const [taskSearch, setTaskSearch] = useState('');
  const [serverSearch, setServerSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState<TaskScopeFilter>('all');
  const [globalPolicyPatch, setGlobalPolicyPatch] = useState<Record<string, unknown>>({});
  const [probeIntervalSec, setProbeIntervalSec] = useState<number>(120);
  const [intervalDraft, setIntervalDraft] = useState<string>('120');
  const [savingInterval, setSavingInterval] = useState(false);

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setLoadError(null);
    try {
      const [tasksData, generalSettings] = await Promise.all([
        apiFetch('/admin/ping'),
        apiFetch('/admin/agent-policy/global').catch(() => null),
      ]);
      if (Array.isArray(tasksData)) setTasks(tasksData);
      const resolvedInterval = resolveProbeIntervalSec(generalSettings) ?? 120;
      const rawPatch = (generalSettings && typeof generalSettings === 'object' && 'patch' in generalSettings
        ? (generalSettings as { patch?: Record<string, unknown> }).patch
        : undefined) ?? {};
      setGlobalPolicyPatch(rawPatch);
      setProbeIntervalSec(resolvedInterval);
      setIntervalDraft(String(resolvedInterval));
    } catch (error) {
      const message = error instanceof Error ? error.message : '探测任务加载失败';
      setLoadError(message);
      toast.error(message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [apiFetch]);

  const taskOrderRef = useRef(0);
  const taskBodyRef = useRef<HTMLTableSectionElement | null>(null);
  const taskDragBoundsRef = useRef<DragBounds | null>(null);
  const taskDragModifiers = useMemo(() => [lockXClampYToBounds(() => taskDragBoundsRef.current)], []);
  const handleTaskDragStart = useCallback(() => {
    const rect = taskBodyRef.current?.getBoundingClientRect();
    taskDragBoundsRef.current = rect ? { top: rect.top, bottom: rect.bottom } : null;
  }, []);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const refreshClients = useCallback(async () => {
    try {
      const clientsData = await apiFetch('/admin/clients');
      if (Array.isArray(clientsData)) {
        setClients(sortClientsByAdminOrder(clientsData as ClientLite[]));
        setClientsLoaded(true);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '服务器列表加载失败');
    }
  }, [apiFetch]);

  const ensureClients = useCallback(async () => {
    if (clientsLoaded) return;
    await refreshClients();
  }, [clientsLoaded, refreshClients]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (viewMode === 'server') void refreshClients();
  }, [refreshClients, viewMode]);

  useEffect(() => {
    void ensureClients();
  }, [ensureClients]);

  const scopedTasks = useMemo(() => {
    return tasks.filter((task) => {
      if (scopeFilter === 'global' && !task.all_clients) return false;
      if (scopeFilter === 'selected' && task.all_clients) return false;
      if (scopeFilter === 'unbound' && !isUnboundTask(task)) return false;
      return true;
    });
  }, [tasks, scopeFilter]);

  const filteredTasks = useMemo(() => {
    const query = taskSearch.trim().toLowerCase();
    return scopedTasks.filter((task) => {
      if (!query) return true;

      return [
        task.name,
        task.type,
        task.target,
        getTaskScopeLabel(task, clients),
      ].join(' ').toLowerCase().includes(query);
    });
  }, [scopedTasks, clients, taskSearch]);

  const serverScopedTasks = scopeFilter === 'unbound' ? tasks : scopedTasks;

  const serverRows = useMemo(() => {
    return clients.map((client) => ({
      client,
      boundTasks: serverScopedTasks.filter((task) => task.all_clients || task.clients?.includes(client.uuid)),
    }));
  }, [clients, serverScopedTasks]);

  const filteredServerRows = useMemo(() => {
    const query = serverSearch.trim().toLowerCase();
    if (!query) return serverRows;

    return serverRows.filter(({ client, boundTasks }) => [
      client.name,
      client.group,
      client.region,
      ...boundTasks.flatMap((task) => [task.name, task.type, task.target]),
    ].filter(Boolean).join(' ').toLowerCase().includes(query));
  }, [serverRows, serverSearch]);

  const globalTaskCount = tasks.filter((task) => task.all_clients).length;
  const unboundTaskCount = tasks.filter(isUnboundTask).length;
  const selectedTaskCount = tasks.length - globalTaskCount - unboundTaskCount;
  const activeSearch = viewMode === 'task' ? taskSearch : serverSearch;
  const currentResultCount = viewMode === 'task' ? filteredTasks.length : filteredServerRows.length;

  const openTaskModal = (task: PingTask | null) => {
    setModal({ type: 'task', task });
    void ensureClients();
  };

  const mergeUpdatedTasks = (updated: PingTask[]) => {
    if (updated.length === 0) return;
    setTasks((current) => current.map((item) => updated.find((task) => task.id === item.id) ?? item));
  };

  const handleDelete = () => runAction('ping:delete', async () => {
    if (modal?.type !== 'delete') return;
    const deletedId = modal.task.id;
    const result = await apiFetch('/admin/ping/delete', {
      method: 'POST',
      body: JSON.stringify({ id: deletedId }),
    });
    if (result.success) {
      toast.success('删除成功');
      setModal(null);
      setTasks((current) => current.filter((task) => task.id !== deletedId));
    } else {
      toast.error(result.error || '删除失败');
    }
  });

  const taskDragDisabled = Boolean(taskSearch.trim()) || scopeFilter !== 'all';

  const handleTaskDragEnd = async (event: DragEndEvent) => {
    taskDragBoundsRef.current = null;
    const { active, over } = event;
    if (!over || active.id === over.id || taskDragDisabled) return;

    const oldIndex = tasks.findIndex((item) => item.id === active.id);
    const newIndex = tasks.findIndex((item) => item.id === over.id);
    if (oldIndex < 0 || newIndex < 0) return;

    const previousTasks = tasks;
    const nextTasks = arrayMove(tasks, oldIndex, newIndex);
    const request = ++taskOrderRef.current;
    setTasks(nextTasks);

    try {
      const result = await apiFetch('/admin/ping/reorder', {
        method: 'POST',
        body: JSON.stringify({ ids: nextTasks.map((item) => item.id) }),
      });
      if (taskOrderRef.current !== request) return;

      if (result.success) {
        toast.success('排序已更新');
      } else {
        toast.error(result.error || '排序失败');
        setTasks(previousTasks);
        void loadData(true);
      }
    } catch (error) {
      if (taskOrderRef.current !== request) return;
      toast.error(error instanceof Error ? error.message : '排序失败');
      setTasks(previousTasks);
      void loadData(true);
    }
  };

  const intervalDirty = intervalDraft.trim() !== String(probeIntervalSec);

  const handleSaveInterval = async () => {
    const parsed = Number(intervalDraft.trim());
    if (!Number.isInteger(parsed) || parsed < 60 || parsed > 3600) {
      toast.error('延迟探测间隔必须是 60 到 3600 秒之间的整数');
      return;
    }
    setSavingInterval(true);
    try {
      await apiFetch('/admin/agent-policy/global', {
        method: 'PUT',
        body: JSON.stringify({ ...globalPolicyPatch, 'ping.intervalSec': parsed }),
      });
      setGlobalPolicyPatch((prev) => ({ ...prev, 'ping.intervalSec': parsed }));
      setProbeIntervalSec(parsed);
      setIntervalDraft(String(parsed));
      toast.success('延迟探测间隔已更新并下发');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存探测间隔失败');
    } finally {
      setSavingInterval(false);
    }
  };

  if (loading) return <Loading />;

  return (
    <div className="sa-scope admin-ping-page admin-dashboard-page">
      <div className="admin-parent-title-row">
        <div className="sa-page-title">
          <Activity size={20} />
          <span>探测任务</span>
        </div>
      </div>

      {loadError && (
        <div className="sa-alert" role="alert">
          <span>{loadError}</span>
          <SaButton variant="outline" size="sm" onClick={() => void loadData()}>重试</SaButton>
        </div>
      )}

      <StatGrid
        label="探测任务概览"
        items={[
          { label: '任务总数', value: String(tasks.length), detail: `当前结果 ${currentResultCount}`, icon: <Activity /> },
          { label: '全局任务', value: String(globalTaskCount), detail: '默认应用到全部服务器', icon: <Globe /> },
          { label: '定向任务', value: String(selectedTaskCount), detail: '只在指定服务器运行', icon: <Server /> },
          { label: '未分配', value: String(unboundTaskCount), detail: unboundTaskCount > 0 ? '尚未绑定服务器，暂不运行' : '没有闲置任务', icon: <Unlink /> },
        ]}
      />

      <SaCard className="admin-ping-panel">
        <div className="sa-toolbar admin-ping-filter-toolbar">
          <div className="sa-toolbar-group">
            <Segmented
              label="视图"
              value={viewMode}
              onChange={(value) => setViewMode(value as TaskViewMode)}
              options={[{ value: 'task', label: '任务视图' }, { value: 'server', label: '服务器视图' }]}
            />
            <div className="sa-search">
              <Search size={14} aria-hidden="true" />
              <input
                className="sa-input admin-ping-search"
                placeholder={viewMode === 'task' ? '搜索任务' : '搜索服务器'}
                aria-label={viewMode === 'task' ? '搜索任务' : '搜索服务器'}
                value={activeSearch}
                onChange={(event) => {
                  if (viewMode === 'task') {
                    setTaskSearch(event.target.value);
                  } else {
                    setServerSearch(event.target.value);
                  }
                }}
              />
            </div>
            <select
              className="sa-input sa-select admin-ping-scope-select"
              aria-label="范围筛选"
              value={scopeFilter}
              onChange={(event) => setScopeFilter(event.target.value as TaskScopeFilter)}
            >
              <option value="all">全部范围</option>
              <option value="global">全局任务</option>
              <option value="selected">定向任务</option>
              <option value="unbound">未分配</option>
            </select>
          </div>
          <div className="sa-toolbar-group">
            <div className="admin-ping-interval-bar">
              <span className="sa-form-label">探测间隔</span>
              <InfoTip text="全局延迟探测周期（60–3600 秒），所有探测任务共用；单机覆盖可在「服务器 → 管理」中配置。" />
              <input
                type="number"
                className="sa-input"
                aria-label="延迟探测间隔（秒）"
                min={60}
                max={3600}
                value={intervalDraft}
                disabled={savingInterval}
                onChange={(event) => setIntervalDraft(event.target.value)}
                style={{ width: 72 }}
              />
              <span className="sa-aside">秒</span>
              <SaButton
                variant="outline"
                size="sm"
                disabled={savingInterval || !intervalDirty}
                onClick={() => void handleSaveInterval()}
              >
                <Save size={13} /> {savingInterval ? '保存中…' : '保存'}
              </SaButton>
            </div>
            <SaButton size="sm" onClick={() => openTaskModal(null)}><Plus size={16} /> 添加任务</SaButton>
          </div>
        </div>

        {viewMode === 'task' ? (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={taskDragModifiers}
            onDragStart={handleTaskDragStart}
            onDragCancel={() => { taskDragBoundsRef.current = null; }}
            onDragEnd={handleTaskDragEnd}
          >
            <div className="sa-table-scroll">
              <table className="sa-table">
                <thead>
                  <tr>
                    <th className="sa-td-narrow" aria-label="排序" />
                    <th style={{ width: '20%', minWidth: 140 }}>名称</th>
                    <th style={{ width: 72 }}>类型</th>
                    <th style={{ width: '28%' }}>目标</th>
                    <th className="sa-col-md" style={{ width: 96 }}>超时</th>
                    <th style={{ width: '22%' }}>应用范围</th>
                    <th className="sa-td-actions">操作</th>
                  </tr>
                </thead>
                <tbody ref={taskBodyRef}>
                  <SortableContext items={filteredTasks.map((task) => task.id)} strategy={verticalListSortingStrategy}>
                    {filteredTasks.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="sa-empty">
                          {taskSearch || scopeFilter !== 'all' ? '没有匹配的探测任务' : '暂无探测任务'}
                        </td>
                      </tr>
                    ) : (
                      filteredTasks.map((task) => (
                        <TaskRow
                          key={task.id}
                          task={task}
                          clients={clients}
                          boundNames={getTaskScopeLabel(task, clients)}
                          onEdit={openTaskModal}
                          onDelete={(task) => setModal({ type: 'delete', task })}
                          dragDisabled={taskDragDisabled}
                        />
                      ))
                    )}
                  </SortableContext>
                </tbody>
              </table>
            </div>
          </DndContext>
        ) : (
          <div className="sa-table-scroll">
            <table className="sa-table">
              <thead>
                <tr>
                  <th>服务器</th>
                  <th className="sa-col-md">分组</th>
                  <th>任务</th>
                  <th className="sa-td-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredServerRows.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="sa-empty">
                      {serverSearch || scopeFilter !== 'all' ? '没有匹配的服务器' : '暂无服务器'}
                    </td>
                  </tr>
                ) : (
                  filteredServerRows.map(({ client, boundTasks }) => (
                    <tr className="sa-tr admin-ping-server-row" key={client.uuid}>
                      <td className="sa-td-server">
                        <div className="sa-name-cell">
                          <span className="sa-ellipsis admin-ping-server-name" title={client.name}>{client.name}</span>
                          {client.region && <SaBadge variant="outline">{client.region}</SaBadge>}
                        </div>
                      </td>
                      <td className="sa-col-md"><span className="sa-muted">{client.group || '未分组'}</span></td>
                      <td>
                        <div className="sa-chips">
                          {boundTasks.length > 0 ? (
                            <>
                              <span className="sa-chip-count">{boundTasks.length} 项</span>
                              {boundTasks.map((task) => {
                                const override = task.client_timeouts?.[client.uuid];
                                const effectiveTimeout = override ?? task.timeout_ms ?? DEFAULT_PING_TIMEOUT_MS;
                                return (
                                  <SaBadge
                                    key={task.id}
                                    variant={task.all_clients ? 'secondary' : 'outline'}
                                    title={`${task.name} / ${task.type.toUpperCase()} / ${task.target} / 超时 ${effectiveTimeout} ms${override !== undefined ? '（已覆写）' : '（默认）'}`}
                                  >
                                    {task.name}{override !== undefined ? ` · ${override}ms` : ''}
                                  </SaBadge>
                                );
                              })}
                            </>
                          ) : (
                            <span className="sa-muted">暂无匹配任务</span>
                          )}
                        </div>
                      </td>
                      <td className="sa-td-actions">
                        <SaButton variant="outline" size="sm" onClick={() => setModal({ type: 'assign', client })} aria-label={`分配 ${client.name} 的监控任务`}>
                          <ListChecks size={14} /> 分配任务
                        </SaButton>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
        <div className="sa-table-footer">当前 {currentResultCount} 项</div>
      </SaCard>

      <TaskDialog
        open={modal?.type === 'task'}
        onOpenChange={(open) => { if (!open) setModal(null); }}
        clients={clients}
        editingTask={modal?.type === 'task' ? modal.task : null}
        onSaved={(task) => {
          if (!task) {
            void loadData();
            return;
          }
          setTasks((current) => {
            const exists = current.some((item) => item.id === task.id);
            return exists
              ? current.map((item) => item.id === task.id ? task : item)
              : [...current, task].sort((a, b) => (a.sort_order || a.id || 0) - (b.sort_order || b.id || 0));
          });
        }}
      />

      <NodeTasksDialog
        client={modal?.type === 'assign' ? modal.client : null}
        tasks={tasks}
        onClose={() => setModal(null)}
        onSaved={(updated) => {
          mergeUpdatedTasks(updated);
          void loadData(true);
        }}
      />

      <ConfirmDialog
        open={modal?.type === 'delete'}
        onOpenChange={(open) => { if (!open) setModal(null); }}
        title="删除探测任务"
        description={<>确定删除 <strong>{modal?.type === 'delete' ? modal.task.name : ''}</strong> 吗？相关 Ping 记录也会被清理。</>}
        confirmLabel="确认删除"
        destructive
        keepOpenOnConfirm
        confirmDisabled={pendingActions.has('ping:delete')}
        onConfirm={() => { void handleDelete(); }}
      />
    </div>
  );
}
