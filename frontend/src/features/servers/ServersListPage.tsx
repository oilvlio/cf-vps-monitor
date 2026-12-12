import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Copy, Eye, EyeOff, Plus, RefreshCw, Search, Server, Settings2, Terminal, Trash2 } from 'lucide-react';
import { apiFetch } from '../../utils/api';
import { useLiveData } from '../../contexts/LiveDataContext';
import type { ClientInfo } from '../../types';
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

export default function ServersListPage() {
  const { liveData } = useLiveData();
  const [loading, setLoading] = useState(true);
  const [clients, setClients] = useState<ClientInfo[]>([]);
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

  const loadClients = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<ClientInfo[]>('/admin/clients');
      const list = Array.isArray(res) ? res : [];
      setClients(list);
      setManageTarget(prev => (prev ? list.find(c => c.uuid === prev.uuid) ?? prev : null));
      setInstallTarget(prev => (prev ? list.find(c => c.uuid === prev.uuid) ?? prev : null));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '加载服务器列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadClients();
  }, [loadClients]);

  const onlineSet = useMemo(() => new Set(liveData?.online ?? []), [liveData?.online]);
  const groups = useMemo(
    () => [...new Set(clients.map(c => (c.group || '').trim()).filter(Boolean))].sort(),
    [clients],
  );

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

  const handleBulkVisibility = async (hidden: boolean) => {
    const uuids = [...selected];
    if (uuids.length === 0) return;
    try {
      await apiFetch('/admin/clients/batch-hide', {
        method: 'POST',
        body: JSON.stringify({ uuids, hidden }),
      });
      toast.success(hidden ? `已隐藏 ${uuids.length} 台服务器` : `已显示 ${uuids.length} 台服务器`);
      setSelected(new Set());
      await loadClients();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '批量更新失败');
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

  const onlineCount = clients.filter(c => onlineSet.has(c.uuid)).length;
  const hiddenCount = clients.filter(c => c.hidden).length;

  return (
    <div className="sa-page">
      <div className="sa-page-head">
        <div>
          <h1 className="sa-page-title">服务器</h1>
          <p className="sa-page-desc">统一管理服务器节点，支持一键生成接入安装命令或弹窗配置节点与单机策略。</p>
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
          { label: '节点总数', value: String(clients.length) },
          { label: '在线节点', value: String(onlineCount) },
          { label: '离线节点', value: String(Math.max(0, clients.length - onlineCount)) },
          { label: '隐藏节点', value: String(hiddenCount) },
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
              <Button variant="outline" size="sm" onClick={() => void handleBulkVisibility(true)}>
                <EyeOff size={13} /> 隐藏
              </Button>
              <Button variant="outline" size="sm" onClick={() => void handleBulkVisibility(false)}>
                <Eye size={13} /> 显示
              </Button>
              <Button variant="outline" size="sm" onClick={() => setConfirmDelete(true)}>
                <Trash2 size={13} /> 删除
              </Button>
            </div>
          )}
        </div>

        <CardHeader title={`节点列表 (${filtered.length})`} />

        {loading ? (
          <div style={{ padding: 24 }} className="sa-muted">加载中…</div>
        ) : filtered.length === 0 ? (
          <div style={{ padding: 32, textAlign: 'center' }} className="sa-muted">
            没有匹配的服务器节点。
          </div>
        ) : (
          <div className="sa-table-scroll">
            <table className="sa-table admin-servers-table">
              <thead>
                <tr>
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
              <tbody>
                {filtered.map(client => {
                  const online = onlineSet.has(client.uuid);
                  return (
                    <tr key={client.uuid} className="sa-tr">
                      <td className="col-check">
                        <Checkbox
                          checked={selected.has(client.uuid)}
                          onCheckedChange={() => toggleSelect(client.uuid)}
                        />
                      </td>
                      <td className="col-name">
                        <button
                          type="button"
                          onClick={() => setManageTarget(client)}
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
                              onClick={() => void copyIp(client.ipv4!)}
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
                              onClick={() => void copyIp(client.ipv6!)}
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
                        <div style={{ display: 'inline-flex', gap: 6 }}>
                          <Button variant="outline" size="sm" onClick={() => setInstallTarget(client)}>
                            <Terminal size={13} /> 安装
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => setManageTarget(client)}>
                            <Settings2 size={13} /> 管理
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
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
        onDeleted={() => void loadClients()}
      />

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="批量删除服务器"
        description={`确定要删除选中的 ${selected.size} 台服务器吗？历史监控和策略覆盖也会一并清理，此操作不可撤销。`}
        confirmLabel="删除"
        destructive
        onConfirm={() => void handleBulkDelete()}
      />
    </div>
  );
}
