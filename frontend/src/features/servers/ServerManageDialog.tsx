import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Save, Trash2 } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import { notifyPublicDataUpdated } from '../../utils/publicDataEvents';
import type { ClientInfo } from '../../types';
import {
  createTrafficLimitFormValue,
  serializeTrafficLimitFormValue,
  type TrafficLimitFormValue,
} from '../../utils/traffic';
import { confirmDiscard } from '../../utils/confirmDiscard';
import {
  Button,
  ConfirmDialog,
  Dialog,
  Switch,
  InfoTip,
} from '../../components/ui/minimal';

export function ServerManageDialog({
  client,
  open,
  onOpenChange,
  onUpdated,
  onDeleted,
}: {
  client: ClientInfo | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: () => void;
  onDeleted: () => void;
}) {
  const apiFetch = useApi();
  const [savingProfile, setSavingProfile] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const baselineRef = useRef('');
  const initializedUuidRef = useRef<string | null>(null);

  const [profileForm, setProfileForm] = useState({
    name: '',
    group: '',
    region: '',
    public_remark: '',
    auto_renewal: false,
    hidden: false,
    price: '',
    billing_cycle: '30',
    currency: 'USD',
    expired_at: '',
    traffic_reset_day: '1',
  });
  const [trafficForm, setTrafficForm] = useState<TrafficLimitFormValue>(() => createTrafficLimitFormValue(0, 'sum'));

  useEffect(() => {
    if (!open || !client) {
      initializedUuidRef.current = null;
      return;
    }
    // 仅在打开弹窗或切换服务器时初始化表单，避免列表刷新时冲掉未保存的草稿。
    if (initializedUuidRef.current === client.uuid) return;
    initializedUuidRef.current = client.uuid;
    const profile = {
      name: client.name || '',
      group: client.group || '',
      region: client.region || '',
      public_remark: client.public_remark || '',
      auto_renewal: Boolean(client.auto_renewal),
      hidden: Boolean(client.hidden),
      price: client.price !== undefined && client.price !== null ? String(client.price) : '',
      billing_cycle: String(client.billing_cycle ?? 30),
      currency: client.currency || 'USD',
      expired_at: client.expired_at ? client.expired_at.slice(0, 10) : '',
      traffic_reset_day: String(client.traffic_reset_day || 1),
    };
    const traffic = createTrafficLimitFormValue(client.traffic_limit, client.traffic_limit_type);
    baselineRef.current = JSON.stringify([profile, traffic]);
    setProfileForm(profile);
    setTrafficForm(traffic);
  }, [open, client]);

  const handleSaveProfile = async () => {
    if (!client) return;
    const resetDay = parseInt(String(profileForm.traffic_reset_day || '1'), 10);
    if (!Number.isFinite(resetDay) || resetDay < 1 || resetDay > 31) {
      toast.error('流量重置日必须是 1 到 31 之间的整数');
      return;
    }
    setSavingProfile(true);
    try {
      const trafficPayload = serializeTrafficLimitFormValue(trafficForm);
      await apiFetch(`/admin/clients/${client.uuid}/edit`, {
        method: 'POST',
        body: JSON.stringify({
          name: profileForm.name.trim(),
          group: profileForm.group.trim(),
          region: profileForm.region.trim(),
          public_remark: profileForm.public_remark.trim(),
          auto_renewal: profileForm.auto_renewal,
          hidden: profileForm.hidden,
          price: profileForm.price ? Number(profileForm.price) : 0,
          billing_cycle: Number(profileForm.billing_cycle) || 0,
          currency: profileForm.currency.trim() || 'USD',
          expired_at: profileForm.expired_at || null,
          traffic_limit: trafficPayload.traffic_limit,
          traffic_limit_type: trafficPayload.traffic_limit_type,
          traffic_reset_day: resetDay,
        }),
      });
      baselineRef.current = JSON.stringify([profileForm, trafficForm]);
      toast.success('服务器配置已保存');
      notifyPublicDataUpdated({ clients: { upsert: [{ uuid: client.uuid }] } });
      onUpdated();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleDeleteServer = async () => {
    if (!client) return;
    try {
      await apiFetch(`/admin/clients/${client.uuid}/remove`, { method: 'POST' });
      toast.success('服务器已删除');
      notifyPublicDataUpdated({ clients: { remove: [client.uuid] } });
      setConfirmDelete(false);
      onOpenChange(false);
      onDeleted();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '删除失败');
    }
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && JSON.stringify([profileForm, trafficForm]) !== baselineRef.current && !confirmDiscard()) return;
          onOpenChange(next);
        }}
        title={client ? `编辑 · ${client.name || client.uuid}` : '编辑服务器'}
        size="lg"
        footer={client ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 8 }}>
            <Button variant="destructive" size="sm" onClick={() => setConfirmDelete(true)}>
              <Trash2 size={13} /> 删除服务器
            </Button>
            <Button size="sm" onClick={() => void handleSaveProfile()} disabled={savingProfile}>
              <Save size={13} /> {savingProfile ? '保存中…' : '保存'}
            </Button>
          </div>
        ) : undefined}
      >
        {client && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <span className="sa-muted" style={{ fontSize: 12, fontFamily: 'var(--font-mono, monospace)' }}>
              UUID: {client.uuid}
            </span>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <h3 style={{ fontSize: 13, fontWeight: 600, margin: 0 }}>基本信息</h3>
              <div className="sa-dialog-grid-2">
                <div className="sa-dialog-cell">
                  <div className="sa-dialog-cell-label"><label htmlFor="server-field-0">服务器名称</label></div>
                  <input
                    id="server-field-0"
                    type="text"
                    className="sa-input"
                    value={profileForm.name}
                    onChange={(e) => setProfileForm(p => ({ ...p, name: e.target.value }))}
                  />
                </div>

                <div className="sa-dialog-cell">
                  <div className="sa-dialog-cell-label"><label htmlFor="server-field-1">分组</label></div>
                  <input
                    id="server-field-1"
                    type="text"
                    className="sa-input"
                    value={profileForm.group}
                    onChange={(e) => setProfileForm(p => ({ ...p, group: e.target.value }))}
                  />
                </div>

                <div className="sa-dialog-cell">
                  <div className="sa-dialog-cell-label">
                    <label htmlFor="server-field-2">地区代码</label>
                    <InfoTip text="例如 JP / US / SG，留空由 GeoIP 自动识别。" />
                  </div>
                  <input
                    id="server-field-2"
                    type="text"
                    className="sa-input"
                    value={profileForm.region}
                    onChange={(e) => setProfileForm(p => ({ ...p, region: e.target.value }))}
                    placeholder="JP / US / SG"
                  />
                </div>

                <div className="sa-dialog-cell">
                  <div className="sa-dialog-cell-label">
                    <label htmlFor="server-field-3">公开备注</label>
                    <InfoTip text="展示在公开监控页面。" />
                  </div>
                  <input
                    id="server-field-3"
                    type="text"
                    className="sa-input"
                    value={profileForm.public_remark}
                    onChange={(e) => setProfileForm(p => ({ ...p, public_remark: e.target.value }))}
                  />
                </div>
              </div>
            </section>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 10, borderTop: '1px solid var(--sa-border, #e2e8f0)', paddingTop: 14 }}>
              <h3 style={{ fontSize: 13, fontWeight: 600, margin: 0 }}>账单与流量</h3>
              <div className="sa-dialog-grid-2">
                <div
                  className="sa-dialog-span"
                  style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}
                >
                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label"><label htmlFor="server-field-4">价格 / 币种</label></div>
                    <div className="sa-dialog-input-row">
                      <input
                    id="server-field-4"
                        type="number"
                        className="sa-input"
                        value={profileForm.price}
                        onChange={(e) => setProfileForm(p => ({ ...p, price: e.target.value }))}
                        placeholder="0"
                        style={{ flex: 1, minWidth: 0 }}
                      />
                      <input
                        type="text"
                        className="sa-input"
                        aria-label="币种"
                        value={profileForm.currency}
                        onChange={(e) => setProfileForm(p => ({ ...p, currency: e.target.value }))}
                        style={{ width: 72, flexShrink: 0 }}
                      />
                    </div>
                  </div>

                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label">
                      <label htmlFor="server-field-5">月流量限额 (GB)</label>
                      <InfoTip text="0 或留空表示不限制。" />
                    </div>
                    <div className="sa-dialog-input-row">
                      <input
                    id="server-field-5"
                        type="number"
                        className="sa-input"
                        value={trafficForm.mode === 'unlimited' ? '' : trafficForm.value}
                        onChange={(e) => {
                          const val = e.target.value;
                          const num = Number(val);
                          setTrafficForm(prev => ({
                            ...prev,
                            mode: val.trim() && Number.isFinite(num) && num > 0 ? 'quota' : 'unlimited',
                            value: val,
                          }));
                        }}
                        placeholder="0 = 不限"
                        style={{ flex: 1, minWidth: 0 }}
                      />
                      <select
                        className="sa-input sa-select"
                        aria-label="流量统计方式"
                        value={trafficForm.type}
                        onChange={(e) => setTrafficForm(prev => ({ ...prev, type: e.target.value as TrafficLimitFormValue['type'] }))}
                        style={{ width: 108, flexShrink: 0 }}
                      >
                        <option value="sum">双向求和</option>
                        <option value="max">取较大值</option>
                        <option value="up">仅出站</option>
                        <option value="down">仅入站</option>
                      </select>
                    </div>
                  </div>

                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label">
                      <label htmlFor="server-field-6">流量重置日</label>
                      <InfoTip text="每月按该日期（1–31）重置流量统计，修改会重新切分当期累计。" />
                    </div>
                    <input
                    id="server-field-6"
                      type="number"
                      min={1}
                      max={31}
                      step={1}
                      className="sa-input"
                      value={profileForm.traffic_reset_day}
                      onChange={(e) => setProfileForm(p => ({ ...p, traffic_reset_day: e.target.value }))}
                      placeholder="1"
                    />
                  </div>
                </div>

                <div
                  className="sa-dialog-span"
                  style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}
                >
                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label"><label htmlFor="server-field-7">计费模式</label></div>
                    <select
                    id="server-field-7"
                      className="sa-input sa-select"
                      aria-label="计费模式"
                      value={profileForm.billing_cycle}
                      onChange={(e) => setProfileForm(p => ({ ...p, billing_cycle: e.target.value }))}
                      style={{ width: '100%' }}
                    >
                      <option value="30">月付</option>
                      <option value="92">季付</option>
                      <option value="184">半年</option>
                      <option value="365">年付</option>
                      <option value="730">两年</option>
                      <option value="1095">三年</option>
                      <option value="-1">一次性</option>
                      <option value="0">不设置</option>
                      {!['30', '92', '184', '365', '730', '1095', '-1', '0'].includes(profileForm.billing_cycle) && (
                        <option value={profileForm.billing_cycle}>{profileForm.billing_cycle} 天</option>
                      )}
                    </select>
                  </div>

                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label"><label htmlFor="server-field-8">到期时间</label></div>
                    <input
                    id="server-field-8"
                      type="date"
                      className="sa-input"
                      value={profileForm.expired_at}
                      onChange={(e) => setProfileForm(p => ({ ...p, expired_at: e.target.value }))}
                    />
                  </div>

                  <div className="sa-dialog-cell-switch">
                    <div className="sa-dialog-cell-label">
                      <label htmlFor="server-field-9">自动续费</label>
                      <InfoTip text="标记该服务器是否开启自动续费，用于账单展示。" />
                    </div>
                    <Switch
                    id="server-field-9"
                      checked={profileForm.auto_renewal}
                      onCheckedChange={(checked) => setProfileForm(p => ({ ...p, auto_renewal: checked }))}
                    />
                  </div>

                  <div className="sa-dialog-cell-switch">
                    <div className="sa-dialog-cell-label">
                      <label htmlFor="server-field-10">隐藏节点</label>
                      <InfoTip text="开启后仅管理员可见，不在公开页面和匿名 API 中展示。" />
                    </div>
                    <Switch
                    id="server-field-10"
                      checked={profileForm.hidden}
                      onCheckedChange={(checked) => setProfileForm(p => ({ ...p, hidden: checked }))}
                    />
                  </div>
                </div>
              </div>
            </section>
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="删除服务器"
        description={`将删除「${client?.name || client?.uuid || ''}」，历史数据与单机策略也会一并清理。如服务器上仍运行着探针，请先执行「卸载 Agent」再删除服务器。`}
        confirmLabel="确认"
        destructive
        onConfirm={() => void handleDeleteServer()}
      />
    </>
  );
}
