import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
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
import { toast } from 'sonner';
import { Tooltip } from 'radix-ui';
import { Bot, Copy, GripVertical, KeyRound, Pencil, Plus, RefreshCw, Search, Server, Terminal, Trash2 } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import { notifyPublicDataUpdated } from '../../utils/publicDataEvents';
import { useLiveData } from '../../contexts/LiveDataContext';
import { monitorNumericId } from '../../utils/monitorNodes';
import type { ClientInfo } from '../../types';
import { lockXClampYToBounds, type DragBounds } from '../../utils/dragModifiers';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Checkbox,
  ConfirmDialog,
  Dialog,
  Field,
  StatGrid,
} from '../../components/ui/minimal';
import { ServerInstallDialog } from './ServerInstallDialog';
import { ServerManageDialog } from './ServerManageDialog';
import { ServerPolicyDialog } from './ServerPolicyDialog';

/** 只显示图标的行操作；名称放在悬停提示和无障碍标签里。 */
function RowAction({ label, serverName, danger, onClick, children }: {
  label: string;
  serverName: string;
  danger?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={danger ? 'admin-row-action is-danger' : 'admin-row-action'}
          aria-label={`${label} ${serverName}`}
          onClick={onClick}
        >
          {children}
        </Button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="sa-scope sa-tooltip" side="top" sideOffset={6}>{label}</Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function SortableServerRow({
  client,
  online,
  checked,
  canReorder,
  onToggleSelect,
  onCopyIp,
  onInstall,
  onManage,
  onAgent,
  onRotate,
  onDelete,
}: {
  client: ClientInfo;
  online: boolean;
  checked: boolean;
  canReorder: boolean;
  onToggleSelect: (uuid: string) => void;
  onCopyIp: (ip: string) => void;
  onInstall: (client: ClientInfo) => void;
  onManage: (client: ClientInfo) => void;
  onAgent: (client: ClientInfo) => void;
  onRotate: (client: ClientInfo) => void;
  onDelete: (client: ClientInfo) => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: client.uuid, disabled: !canReorder });

  const rowStyle: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    position: 'relative',
    zIndex: isDragging ? 2 : undefined,
    opacity: isDragging ? 0.85 : 1,
    background: isDragging ? 'var(--sa-surface-elevated, #f8fafc)' : undefined,
  };

  return (
    <tr ref={setNodeRef} style={rowStyle} className="sa-tr">
      <td className="col-drag" style={{ width: 32, paddingRight: 0 }}>
        <button
          type="button"
          aria-label={`拖动排序 ${client.name || client.uuid}`}
          title={canReorder ? '拖动调整排序' : '清空搜索与分组筛选后可拖动排序'}
          disabled={!canReorder}
          {...(canReorder ? attributes : {})}
          {...(canReorder ? listeners : {})}
          style={{
            background: 'none',
            border: 'none',
            padding: 4,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'inherit',
            opacity: canReorder ? 0.55 : 0.2,
            cursor: canReorder ? (isDragging ? 'grabbing' : 'grab') : 'not-allowed',
            touchAction: 'none',
          }}
        >
          <GripVertical size={14} />
        </button>
      </td>
      <td className="col-check">
        <Checkbox
          checked={checked}
          onCheckedChange={() => onToggleSelect(client.uuid)}
        />
      </td>
      <td className="col-name">
        <button
          type="button"
          onClick={() => onManage(client)}
          style={{
            fontWeight: 600,
            color: 'inherit',
            background: 'none',
            border: 'none',
            padding: 0,
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <Server size={14} />
          <span>{client.name || client.uuid}</span>
        </button>
        <div style={{ display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
          {client.group && <Badge variant="outline">{client.group}</Badge>}
          {client.hidden && <Badge variant="secondary">隐藏</Badge>}
        </div>
      </td>
      <td className="col-status">
        <Badge variant={online ? 'success' : 'secondary'}>
          {online ? '在线' : '离线'}
        </Badge>
      </td>
      <td className="col-ip sa-mono" style={{ fontSize: 12 }}>
        <div className="sa-ip-stack">
          {client.ipv4 ? (
            <button
              type="button"
              className="sa-ip-copy-btn"
              title={`点击复制 ${client.ipv4}`}
              onClick={() => onCopyIp(client.ipv4!)}
            >
              <span>{client.ipv4}</span>
              <Copy size={12} className="sa-ip-copy-icon" aria-hidden="true" />
            </button>
          ) : (
            <span>-</span>
          )}
          {client.ipv6 && (
            <button
              type="button"
              className="sa-ip-copy-btn sa-muted"
              title={`点击复制 ${client.ipv6}`}
              onClick={() => onCopyIp(client.ipv6!)}
            >
              <span>{client.ipv6}</span>
              <Copy size={12} className="sa-ip-copy-icon" aria-hidden="true" />
            </button>
          )}
        </div>
      </td>
      <td className="col-version" style={{ fontSize: 12 }}>
        {client.version || '-'}
      </td>
      <td className="sa-td-actions">
        <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <RowAction label="安装" serverName={client.name || client.uuid} onClick={() => onInstall(client)}>
            <Terminal size={14} aria-hidden="true" />
          </RowAction>
          <RowAction label="编辑" serverName={client.name || client.uuid} onClick={() => onManage(client)}>
            <Pencil size={14} aria-hidden="true" />
          </RowAction>
          <RowAction label="Agent" serverName={client.name || client.uuid} onClick={() => onAgent(client)}>
            <Bot size={14} aria-hidden="true" />
          </RowAction>
          <span className="admin-row-action-divider" aria-hidden="true" />
          <RowAction label="轮换 Token" serverName={client.name || client.uuid} danger onClick={() => onRotate(client)}>
            <KeyRound size={14} aria-hidden="true" />
          </RowAction>
          <RowAction label="删除" serverName={client.name || client.uuid} danger onClick={() => onDelete(client)}>
            <Trash2 size={14} aria-hidden="true" />
          </RowAction>
        </div>
      </td>
    </tr>
  );
}

export default function ServersListPage() {
  const apiFetch = useApi();
  const { liveData } = useLiveData();
  const [loading, setLoading] = useState(true);
  const [clients, setClients] = useState<ClientInfo[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('__all__');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newGroup, setNewGroup] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [manageTarget, setManageTarget] = useState<ClientInfo | null>(null);
  const [installTarget, setInstallTarget] = useState<ClientInfo | null>(null);
  const [policyTarget, setPolicyTarget] = useState<ClientInfo | null>(null);
  const [rotateTarget, setRotateTarget] = useState<ClientInfo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ClientInfo | null>(null);

  const clientListRef = useRef<HTMLTableSectionElement>(null);
  const clientDragBoundsRef = useRef<DragBounds | null>(null);
  const clientOrderRef = useRef(0);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const dragModifiers = useMemo(
    () => [lockXClampYToBounds(() => clientDragBoundsRef.current)],
    [],
  );

  const loadClients = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await apiFetch<ClientInfo[]>('/admin/clients');
      const list = Array.isArray(res) ? res : [];
      setClients(list);
      setManageTarget(prev => (prev ? list.find(c => c.uuid === prev.uuid) ?? prev : null));
      setInstallTarget(prev => (prev ? list.find(c => c.uuid === prev.uuid) ?? prev : null));
      setPolicyTarget(prev => (prev ? list.find(c => c.uuid === prev.uuid) ?? prev : null));
    } catch (error) {
      const msg = error instanceof Error ? error.message : '加载服务器列表失败';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    void loadClients();
  }, [loadClients]);

  const onlineSet = useMemo(() => new Set(liveData?.online ?? []), [liveData?.online]);
  const groups = useMemo(
    () => [...new Set(clients.map(c => (c.group || '').trim()).filter(Boolean))].sort(),
    [clients],
  );

  const isFiltered = Boolean(search.trim()) || groupFilter !== '__all__';
  const canReorder = !isFiltered && clients.length > 1;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return clients.filter(client => {
      if (groupFilter !== '__all__' && (client.group || '').trim() !== groupFilter) return false;
      if (!q) return true;
      return (
        (client.name || '').toLowerCase().includes(q)
        || client.uuid.toLowerCase().includes(q)
        || (client.ipv4 || '').toLowerCase().includes(q)
        || (client.ipv6 || '').toLowerCase().includes(q)
        || (client.group || '').toLowerCase().includes(q)
      );
    });
  }, [clients, search, groupFilter]);

  useEffect(() => {
    setSelected(prev => {
      if (prev.size === 0) return prev;
      const visible = new Set(filtered.map(c => c.uuid));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visible.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [filtered]);

  const handleDragStart = () => {
    const rect = clientListRef.current?.getBoundingClientRect();
    clientDragBoundsRef.current = rect ? { top: rect.top, bottom: rect.bottom } : null;
  };

  const handleDragEnd = async (event: DragEndEvent) => {
    clientDragBoundsRef.current = null;
    if (!canReorder) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const oldIndex = clients.findIndex(item => item.uuid === active.id);
    const newIndex = clients.findIndex(item => item.uuid === over.id);
    if (oldIndex < 0 || newIndex < 0) return;

    const previousClients = clients;
    const nextClients = arrayMove(clients, oldIndex, newIndex);
    const request = ++clientOrderRef.current;
    setClients(nextClients);

    try {
      await apiFetch('/admin/clients/reorder', {
        method: 'POST',
        body: JSON.stringify({ uuids: nextClients.map(item => item.uuid) }),
      });
      if (clientOrderRef.current !== request) return;
      notifyPublicDataUpdated({ clients: { upsert: [] } });
      toast.success('服务器排序已保存');
    } catch (error) {
      if (clientOrderRef.current === request) {
        setClients(previousClients);
      }
      toast.error(error instanceof Error ? error.message : '排序保存失败');
    }
  };

  const toggleSelect = (uuid: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(uuid)) next.delete(uuid);
      else next.add(uuid);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (filtered.length > 0 && filtered.every(c => selected.has(c.uuid))) {
      setSelected(new Set());
    } else {
      setSelected(new Set(filtered.map(c => c.uuid)));
    }
  };

  const handleRotateToken = async () => {
    if (!rotateTarget) return;
    try {
      await apiFetch(`/admin/clients/${rotateTarget.uuid}/token/rotate`, { method: 'POST' });
      toast.success('已轮换 Token 并踢出在线 Agent，请重新执行安装命令');
      setRotateTarget(null);
      await loadClients();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '轮换 Token 失败');
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    const { uuid } = deleteTarget;
    try {
      await apiFetch(`/admin/clients/${uuid}/remove`, { method: 'POST' });
      toast.success('服务器已删除');
      notifyPublicDataUpdated({ clients: { remove: [uuid] } });
      setSelected(prev => new Set([...prev].filter(id => id !== uuid)));
      setDeleteTarget(null);
      await loadClients();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '删除失败');
    }
  };

  const handleBulkDelete = async () => {
    const uuids = [...selected];
    if (uuids.length === 0) return;
    try {
      await apiFetch('/admin/clients/batch-remove', {
        method: 'POST',
        body: JSON.stringify({ uuids }),
      });
      toast.success(`已删除 ${uuids.length} 台服务器`);
      notifyPublicDataUpdated({ clients: { remove: uuids } });
      setSelected(new Set());
      setConfirmDelete(false);
      await loadClients();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '批量删除失败');
    }
  };

  const handleCreate = async () => {
    if (!newName.trim()) {
      toast.error('请输入服务器名称');
      return;
    }
    setSaving(true);
    try {
      const created = await apiFetch<{ uuid?: string; client?: ClientInfo }>('/admin/clients/add', {
        method: 'POST',
        body: JSON.stringify({ name: newName.trim(), group: newGroup.trim() }),
      });
      const uuid = created.uuid || created.client?.uuid;
      toast.success('服务器已创建');
      setCreating(false);
      setNewName('');
      setNewGroup('');
      const res = await apiFetch<ClientInfo[]>('/admin/clients');
      const list = Array.isArray(res) ? res : [];
      setClients(list);
      notifyPublicDataUpdated({ clients: { upsert: uuid ? [{ uuid }] : [] } });
      if (uuid) {
        const target = list.find(c => c.uuid === uuid) || created.client || null;
        if (target) setInstallTarget(target);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '创建失败');
    } finally {
      setSaving(false);
    }
  };

  const copyIp = useCallback(async (ip: string) => {
    try {
      await navigator.clipboard.writeText(ip);
      toast.success(`已复制 ${ip}`);
    } catch {
      toast.error('复制失败，请手动复制');
    }
  }, []);

  const onlineCount = clients.filter(c => onlineSet.has(String(monitorNumericId(c.uuid)))).length;

  return (
    <div className="sa-page">
      <div className="sa-page-head">
        <div>
          <h1 className="sa-page-title">服务器</h1>
          <p className="sa-page-desc">统一管理服务器，支持一键生成接入安装命令、拖动调整排序或弹窗配置服务器与单机策略。</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Button variant="outline" size="sm" onClick={() => void loadClients()} disabled={loading}>
            <RefreshCw size={14} /> 刷新
          </Button>
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus size={14} /> 添加服务器
          </Button>
        </div>
      </div>

      <StatGrid
        label="服务器概览"
        items={[
          { label: '服务器总数', value: String(clients.length) },
          { label: '在线服务器', value: String(onlineCount) },
          { label: '离线服务器', value: String(Math.max(0, clients.length - onlineCount)) },
        ]}
      />

      <Card>
        <div style={{ padding: 14, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--sa-border, #e2e8f0)' }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', flex: 1 }}>
            <div style={{ position: 'relative', minWidth: 220, flex: '1 1 240px', maxWidth: 340 }}>
              <Search size={14} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', opacity: 0.5 }} />
              <input
                type="text"
                className="sa-input"
                placeholder="搜索名称、UUID、IP 或分组…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ width: '100%', paddingLeft: 30 }}
              />
            </div>
            <select
              className="sa-input sa-select"
              aria-label="按分组筛选"
              value={groupFilter}
              onChange={(e) => setGroupFilter(e.target.value)}
            >
              <option value="__all__">全部分组</option>
              {groups.map(g => (
                <option key={g} value={g}>{g}</option>
              ))}
            </select>
          </div>

          {selected.size > 0 && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <span className="sa-muted" style={{ fontSize: 12 }}>已选 {selected.size} 台</span>
              <Button variant="outline" size="sm" onClick={() => setConfirmDelete(true)}>
                <Trash2 size={13} /> 删除
              </Button>
            </div>
          )}
        </div>

        <CardHeader title={`服务器列表 (${filtered.length})`} />

        {loadError && (
          <div className="sa-alert" role="alert">
            <span>加载失败：{loadError}</span>
            <Button variant="outline" size="sm" onClick={() => void loadClients()} disabled={loading}>重试</Button>
          </div>
        )}

        {loading && clients.length === 0 ? (
          <div style={{ padding: 24 }} className="sa-muted">加载中…</div>
        ) : filtered.length === 0 ? (
          <div style={{ padding: 32, textAlign: 'center' }} className="sa-muted">
            {clients.length > 0 ? '没有匹配的服务器。' : loadError ? '暂时无法显示服务器。' : '还没有服务器，点击右上角「添加服务器」。'}
          </div>
        ) : (
          <Tooltip.Provider delayDuration={120}>
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={dragModifiers}
            onDragStart={handleDragStart}
            onDragCancel={() => { clientDragBoundsRef.current = null; }}
            onDragEnd={(event) => void handleDragEnd(event)}
          >
            <SortableContext items={filtered.map(c => c.uuid)} strategy={verticalListSortingStrategy}>
              <div className="sa-table-scroll">
                <table className="sa-table admin-servers-table">
                  <thead>
                    <tr>
                      <th className="col-drag" style={{ width: 32 }} aria-label="排序" />
                      <th className="col-check">
                        <Checkbox
                          checked={filtered.length > 0 && filtered.every(c => selected.has(c.uuid))}
                          onCheckedChange={toggleSelectAll}
                        />
                      </th>
                      <th className="col-name">名称 / 分组</th>
                      <th className="col-status">状态</th>
                      <th className="col-ip">IP 地址</th>
                      <th className="col-version">版本</th>
                      <th className="sa-td-actions">操作</th>
                    </tr>
                  </thead>
                  <tbody ref={clientListRef}>
                    {filtered.map(client => (
                      <SortableServerRow
                        key={client.uuid}
                        client={client}
                        online={onlineSet.has(String(monitorNumericId(client.uuid)))}
                        checked={selected.has(client.uuid)}
                        canReorder={canReorder}
                        onToggleSelect={toggleSelect}
                        onCopyIp={(ip) => void copyIp(ip)}
                        onInstall={setInstallTarget}
                        onManage={setManageTarget}
                        onAgent={setPolicyTarget}
                        onRotate={setRotateTarget}
                        onDelete={setDeleteTarget}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            </SortableContext>
          </DndContext>
          </Tooltip.Provider>
        )}
      </Card>

      <Dialog
        open={creating}
        onOpenChange={setCreating}
        title="添加服务器"
        size="md"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <Field
            label="服务器名称"
            value={newName}
            onChange={setNewName}
            placeholder="例如：Tokyo-Edge-01"
          />
          <Field
            label="分组（可选）"
            value={newGroup}
            onChange={setNewGroup}
            placeholder="例如：JP / Core"
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
            <Button variant="outline" onClick={() => setCreating(false)}>取消</Button>
            <Button onClick={() => void handleCreate()} disabled={saving}>
              {saving ? '创建中…' : '创建并获取接入命令'}
            </Button>
          </div>
        </div>
      </Dialog>

      <ServerInstallDialog
        client={installTarget}
        open={Boolean(installTarget)}
        onOpenChange={(open) => { if (!open) setInstallTarget(null); }}
      />

      <ServerManageDialog
        client={manageTarget}
        open={Boolean(manageTarget)}
        onOpenChange={(open) => { if (!open) setManageTarget(null); }}
        onUpdated={() => void loadClients()}
      />

      <ServerPolicyDialog
        client={policyTarget}
        open={Boolean(policyTarget)}
        onOpenChange={(open) => { if (!open) setPolicyTarget(null); }}
      />

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="批量删除服务器"
        description={(() => {
          const names = clients.filter(c => selected.has(c.uuid)).map(c => c.name || c.uuid);
          const preview = names.length > 8
            ? `${names.slice(0, 8).join('、')} 等共 ${names.length} 台`
            : `${names.join('、')}（共 ${names.length} 台）`;
          return `将删除：${preview}。历史监控和策略覆盖也会一并清理，此操作不可撤销。如服务器上仍运行着探针，请先执行「卸载 Agent」后再删除服务器。`;
        })()}
        confirmLabel="确认"
        destructive
        onConfirm={() => void handleBulkDelete()}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        title="删除服务器"
        description={`将删除「${deleteTarget?.name || deleteTarget?.uuid || ''}」，历史数据与单机策略也会一并清理，此操作不可撤销。如服务器上仍运行着探针，请先执行「卸载 Agent」再删除。`}
        confirmLabel="删除"
        destructive
        onConfirm={() => void handleDelete()}
      />

      <ConfirmDialog
        open={Boolean(rotateTarget)}
        onOpenChange={(open) => { if (!open) setRotateTarget(null); }}
        title="轮换服务器 Token"
        description={`轮换「${rotateTarget?.name || rotateTarget?.uuid || ''}」的接入凭证后，当前在线的 Agent 会立即被踢下线并无法继续上报，之后需要重新执行安装命令才能接入。`}
        confirmLabel="确认"
        destructive
        onConfirm={() => void handleRotateToken()}
      />
    </div>
  );
}
