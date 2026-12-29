import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Save, Send } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import { Button, Card, CardHeader, Field, Rows } from '../../components/ui/minimal';

export default function AlertChannelsPage() {
  const apiFetch = useApi();
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});

  const loadChannels = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await apiFetch<Record<string, string>>('/admin/alert-channels');
      setForm(res || {});
      setLoaded(true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '加载通知渠道失败';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  const update = (key: string, value: string) => {
    setForm(prev => ({ ...prev, [key]: value }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await apiFetch('/admin/alert-channels', {
        method: 'PUT',
        // 清空的字段按默认值保存。
        body: JSON.stringify({
          ...form,
          ...(form.webhook_retry_count === '' && { webhook_retry_count: '1' }),
          ...(form.webhook_body_template === '' && { webhook_body_template: '{"message":"{{message}}","title":"{{title}}"}' }),
        }),
      });
      toast.success('通知渠道已保存');
      await loadChannels();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存通知渠道失败');
    } finally {
      setSaving(false);
    }
  };

  const method = form.notification_method || 'telegram';
  const secretHint = (key: string) => {
    if (form[`${key}_set`] !== 'true') return undefined;
    const preview = form[`${key}_preview`];
    return preview ? `已保存（${preview}），留空则保持不变` : '已保存，留空则保持不变';
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      await apiFetch('/admin/test/sendMessage', {
        method: 'POST',
        body: JSON.stringify({
          channel: method,
          settings: {
            ...form,
            notification_method: method,
          },
        }),
      });
      toast.success('测试通知已发送');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '发送测试通知失败');
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="sa-page">
      <div className="sa-page-head">
        <div>
          <h1 className="sa-page-title">通知渠道</h1>
          <p className="sa-page-desc">配置全局通知发送渠道（Telegram Bot 或自定义 Webhook）。</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Button variant="outline" size="sm" onClick={() => void handleTest()} disabled={testing || loading || !loaded}>
            <Send size={14} /> {testing ? '发送中…' : '发送测试通知'}
          </Button>
          <Button size="sm" onClick={() => void handleSave()} disabled={saving || loading || !loaded}>
            <Save size={14} /> {saving ? '保存中…' : '保存'}
          </Button>
        </div>
      </div>

      {loadError && (
        <div className="sa-alert" role="alert">
          <span>加载失败：{loadError}</span>
          <Button variant="outline" size="sm" onClick={() => void loadChannels()} disabled={loading}>重试</Button>
        </div>
      )}

      <Card>
        <CardHeader title="渠道方式" description="选择接收通知的目标方式。" />
        <Rows>
          <div className="sa-row">
            <div>
              <div style={{ fontWeight: 500 }}>通知方式</div>
              <div className="sa-muted" style={{ fontSize: 12 }}>支持 Telegram、Webhook 或关闭通知。</div>
            </div>
            <select
              className="sa-input sa-select"
              aria-label="通知方式"
              value={method}
              onChange={(e) => update('notification_method', e.target.value)}
            >
              <option value="telegram">Telegram</option>
              <option value="webhook">Webhook</option>
              <option value="none">关闭通知</option>
            </select>
          </div>
        </Rows>
      </Card>

      {method === 'telegram' && (
        <Card>
          <CardHeader title="Telegram 配置" description="填写 Bot Token 与目标 Chat ID。" />
          <Rows>
            <Field
              label="Bot Token"
              type="password"
              value={form.telegram_bot_token || ''}
              onChange={(v) => update('telegram_bot_token', v)}
              placeholder={form.telegram_bot_token_set === 'true' ? (form.telegram_bot_token_preview || '已保存，留空保持不变') : '123456:ABC-DEF...'}
              hint={secretHint('telegram_bot_token')}
            />
            <Field
              label="Chat ID"
              value={form.telegram_chat_id || ''}
              onChange={(v) => update('telegram_chat_id', v)}
              placeholder={form.telegram_chat_id_set === 'true' ? (form.telegram_chat_id_preview || '已保存，留空保持不变') : '-1001234567890'}
              hint={secretHint('telegram_chat_id')}
            />
          </Rows>
        </Card>
      )}

      {method === 'webhook' && (
        <Card>
          <CardHeader title="Webhook 配置" description="支持通用 JSON、Slack、Discord、飞书、钉钉、企业微信或自定义模板。" />
          <Rows>
            <Field
              label="Webhook URL"
              value={form.webhook_url || ''}
              onChange={(v) => update('webhook_url', v)}
              placeholder={form.webhook_url_set === 'true' ? (form.webhook_url_preview || '已保存，留空保持不变') : 'https://example.com/webhook'}
              hint={secretHint('webhook_url')}
            />
            <div className="sa-row">
              <div>
                <div style={{ fontWeight: 500 }}>消息格式</div>
              </div>
              <select
                className="sa-input sa-select"
                aria-label="消息格式"
                value={form.webhook_format || 'generic'}
                onChange={(e) => update('webhook_format', e.target.value)}
              >
                <option value="generic">Generic JSON</option>
                <option value="slack">Slack</option>
                <option value="discord">Discord</option>
                <option value="feishu">飞书 (Feishu)</option>
                <option value="dingtalk">钉钉 (DingTalk)</option>
                <option value="wecom">企业微信 (WeCom)</option>
                <option value="custom">Custom Template</option>
              </select>
            </div>
            <Field
              label="签名密钥 (Secret)"
              type="password"
              value={form.webhook_secret || ''}
              onChange={(v) => update('webhook_secret', v)}
              placeholder={form.webhook_secret_set === 'true' ? (form.webhook_secret_preview || '已保存，留空保持不变') : undefined}
              hint={secretHint('webhook_secret')}
            />
            <Field
              label="重试次数 (1~3)"
              type="number"
              value={form.webhook_retry_count ?? '1'}
              onChange={(v) => update('webhook_retry_count', v)}
            />
            {form.webhook_format === 'custom' && (
              <>
                <div className="sa-row">
                  <div style={{ fontWeight: 500 }}>HTTP 方法</div>
                  <select
                    className="sa-input sa-select"
                    aria-label="HTTP 方法"
                    value={form.webhook_method || 'POST'}
                    onChange={(e) => update('webhook_method', e.target.value)}
                  >
                    <option value="POST">POST</option>
                    <option value="GET">GET</option>
                  </select>
                </div>
                <Field
                  label="Content-Type"
                  value={form.webhook_content_type ?? 'application/json'}
                  onChange={(v) => update('webhook_content_type', v)}
                />
                <Field
                  label="自定义请求体模板"
                  hint="支持 {{title}} 和 {{message}} 占位符。"
                  value={form.webhook_body_template ?? '{"message":"{{message}}","title":"{{title}}"}'}
                  onChange={(v) => update('webhook_body_template', v)}
                />
              </>
            )}
          </Rows>
        </Card>
      )}
    </div>
  );
}
