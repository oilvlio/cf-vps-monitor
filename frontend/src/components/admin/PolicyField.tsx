import { useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Badge, Button, Switch, InfoTip } from '../ui/minimal';
import type { PolicyFieldMeta, PolicySource } from '../../features/agent/policySchema';

const SOURCE_LABELS: Record<PolicySource, { label: string; variant: 'secondary' | 'info' | 'warning' | 'success' }> = {
  default: { label: '默认', variant: 'secondary' },
  global: { label: '全局', variant: 'info' },
  server: { label: '本机', variant: 'success' },
};

function ListTextarea({ label, text, disabled, onChange }: {
  label: string;
  text: string;
  disabled?: boolean;
  onChange: (list: string[]) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <textarea
      className="sa-textarea"
      aria-label={label}
      rows={3}
      value={draft ?? text}
      disabled={disabled}
      onChange={(e) => {
        setDraft(e.target.value);
        onChange(e.target.value.split(/\r?\n/).map(item => item.trim()).filter(Boolean));
      }}
      onBlur={() => setDraft(null)}
      placeholder="每行一个 URL"
      style={{ width: '100%', fontFamily: 'var(--font-mono, monospace)', fontSize: 12 }}
    />
  );
}

export function PolicyField({
  meta,
  value,
  source,
  overridden,
  forcedNote,
  disabled,
  wide,
  onChange,
  onReset,
}: {
  meta: PolicyFieldMeta;
  value: unknown;
  source: PolicySource;
  overridden: boolean;
  forcedNote?: string;
  disabled?: boolean;
  wide?: boolean;
  onChange: (nextValue: unknown) => void;
  onReset?: () => void;
}) {
  const badge = SOURCE_LABELS[source] ?? SOURCE_LABELS.default;

  const renderControl = () => {
    if (meta.type === 'boolean') {
      return (
        <Switch
          checked={Boolean(value)}
          onCheckedChange={(checked) => onChange(checked)}
          disabled={disabled}
        />
      );
    }
    if (meta.type === 'enum' && meta.options) {
      return (
        <select
          className="sa-input sa-select"
          aria-label={meta.label}
          value={String(value ?? meta.defaultValue)}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          style={{ width: '100%' }}
        >
          {meta.options.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      );
    }
    if (meta.type === 'string_list') {
      const text = Array.isArray(value) ? value.join('\n') : String(value ?? '');
      return <ListTextarea label={meta.label} text={text} disabled={disabled} onChange={onChange} />;
    }
    if (meta.type === 'integer' || meta.type === 'number') {
      return (
        <div className={`sa-input-wrap${meta.unit ? ' has-suffix' : ''}`} style={{ width: '100%' }}>
          <input
            type="number"
            className="sa-input"
            aria-label={meta.label}
            min={meta.min}
            max={meta.max}
            step={meta.step ?? 1}
            value={value === undefined || value === null ? '' : String(value)}
            disabled={disabled}
            onChange={(e) => {
              const raw = e.target.value.trim();
              if (!raw) {
                onChange('');
                return;
              }
              const num = e.target.valueAsNumber;
              if (!Number.isFinite(num)) return;
              onChange(meta.type === 'number' ? num : Math.floor(num));
            }}
          />
          {meta.unit && <span className="sa-input-suffix" aria-hidden="true">{meta.unit}</span>}
        </div>
      );
    }
    return (
      <input
        type="text"
        className="sa-input"
        value={String(value ?? '')}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        style={{ width: '100%' }}
      />
    );
  };

  return (
    <div className={`sa-policy-card${wide ? ' is-wide' : ''}`}>
      <div className="sa-policy-head" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
          <span style={{ fontWeight: 500, fontSize: 13 }}>{meta.label}</span>
          <InfoTip text={meta.hint} />
          <Badge variant={badge.variant}>{badge.label}</Badge>
          {forcedNote && <Badge variant="warning">{forcedNote}</Badge>}
        </div>
        {overridden && onReset && (
          <Button
            variant="outline"
            size="sm"
            onClick={onReset}
            disabled={disabled}
            title="恢复继承上级策略"
          >
            <RotateCcw size={12} /> 继承
          </Button>
        )}
      </div>
      <div>{renderControl()}</div>
    </div>
  );
}
