import { useEffect, useId, useRef, useState } from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { Button, Dialog, FormInput, Segmented } from './ui/minimal';
import { buildApiRequest } from '../utils/api';
import { normalizeMfaCode, registerMfaStepUpHandler, type MfaMethod } from '../utils/mfa';

export default function MfaStepUpDialog() {
  const formId = useId();
  const resolver = useRef<((value: boolean) => void) | null>(null);
  const pendingRequestRef = useRef<{ resolver: (value: boolean) => void; controller: AbortController } | null>(null);
  const [open, setOpen] = useState(false);
  const [method, setMethod] = useState<MfaMethod>('totp');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const finish = (success: boolean) => {
    if (!resolver.current) return;
    const resolve = resolver.current;
    resolver.current = null;
    pendingRequestRef.current?.controller.abort();
    pendingRequestRef.current = null;
    setOpen(false);
    setSubmitting(false);
    setCode('');
    setError('');
    setMethod('totp');
    resolve(success);
  };

  useEffect(() => registerMfaStepUpHandler(() => new Promise<boolean>((resolve) => {
    resolver.current = resolve;
    setOpen(true);
  })), []);

  useEffect(() => () => {
    pendingRequestRef.current?.controller.abort();
    pendingRequestRef.current = null;
    resolver.current?.(false);
    resolver.current = null;
  }, []);

  const submit = async () => {
    const activeResolver = resolver.current;
    if (!activeResolver || pendingRequestRef.current) return;
    const normalized = normalizeMfaCode(code, method);
    if (!normalized) {
      setError(method === 'totp' ? '请输入 6 位动态验证码' : '恢复码格式无效');
      return;
    }

    const request = { resolver: activeResolver, controller: new AbortController() };
    pendingRequestRef.current = request;
    const isCurrent = () => resolver.current === activeResolver && pendingRequestRef.current === request;
    setSubmitting(true);
    setError('');
    try {
      const { url, init } = buildApiRequest('/admin/account/mfa/step-up', {
        method: 'POST',
        signal: request.controller.signal,
        body: JSON.stringify({ method, code: normalized }),
      });
      const response = await fetch(url, init);
      const data = await response.json().catch(() => ({}));
      if (!isCurrent()) return;
      if (!response.ok) {
        setError(data.error || '验证失败');
        return;
      }
      finish(true);
    } catch {
      if (isCurrent()) setError('网络错误，请稍后重试');
    } finally {
      if (pendingRequestRef.current === request) {
        pendingRequestRef.current = null;
        setSubmitting(false);
      }
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) finish(false);
      }}
      size="sm"
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <ShieldCheck size={18} />
          确认敏感操作
        </span>
      }
      description="本次验证通过后，5 分钟内执行敏感操作无需重复输入。"
      footer={
        <>
          <Button variant="outline" onClick={() => finish(false)}>
            取消
          </Button>
          <Button type="submit" form={formId} disabled={submitting}>
            <KeyRound size={16} />{submitting ? '验证中...' : '确认'}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
      >
        <Segmented
          label="验证方式"
          value={method}
          disabled={submitting}
          onChange={(value) => {
            if (pendingRequestRef.current) return;
            setMethod(value);
            setCode('');
            setError('');
          }}
          options={[
            { value: 'totp', label: '动态验证码' },
            { value: 'recovery_code', label: '恢复码' },
          ]}
        />

        <FormInput
          label={method === 'totp' ? '6 位验证码' : '一次性恢复码'}
          value={code}
          onChange={setCode}
          disabled={submitting}
          placeholder={method === 'totp' ? '000000' : 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX'}
          autoComplete="one-time-code"
          inputMode={method === 'totp' ? 'numeric' : 'text'}
          autoFocus
        />

        {error && (
          <div className="sa-alert" role="alert" style={{ color: 'var(--sa-destructive)' }}>
            {error}
          </div>
        )}
      </form>
    </Dialog>
  );
}
