import { Checkbox, Segmented } from '../ui/minimal';

export interface AlertScopeValue {
  mode: 'all' | 'groups' | 'servers';
  ids: string[];
}

export function ScopePicker({
  value,
  onChange,
  groups,
  servers,
}: {
  value: AlertScopeValue;
  onChange: (next: AlertScopeValue) => void;
  groups: string[];
  servers: Array<{ uuid: string; name: string; group?: string }>;
}) {
  const toggleId = (id: string) => {
    const exists = value.ids.includes(id);
    const nextIds = exists ? value.ids.filter(item => item !== id) : [...value.ids, id];
    onChange({ ...value, ids: nextIds });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <Segmented<'all' | 'groups' | 'servers'>
        value={value.mode}
        onChange={(mode) => onChange({ mode, ids: mode === value.mode ? value.ids : [] })}
        options={[
          { value: 'all', label: '全部服务器' },
          { value: 'groups', label: '指定分组' },
          { value: 'servers', label: '指定服务器' },
        ]}
      />

      {value.mode === 'groups' && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, padding: '8px 0' }}>
          {groups.length === 0 ? (
            <span className="sa-muted" style={{ fontSize: 12 }}>暂无分组，请先在服务器资料中设置分组。</span>
          ) : groups.map(group => (
            <label
              key={group}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}
            >
              <Checkbox
                checked={value.ids.includes(group)}
                onCheckedChange={() => toggleId(group)}
              />
              <span>{group}</span>
            </label>
          ))}
        </div>
      )}

      {value.mode === 'servers' && (
        <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--sa-border, #e2e8f0)', borderRadius: 6, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {servers.length === 0 ? (
            <span className="sa-muted" style={{ fontSize: 12 }}>暂无服务器</span>
          ) : servers.map(server => (
            <label
              key={server.uuid}
              style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13 }}
            >
              <Checkbox
                checked={value.ids.includes(server.uuid)}
                onCheckedChange={() => toggleId(server.uuid)}
              />
              <span>{server.name || server.uuid}</span>
              {server.group && <span className="sa-muted" style={{ fontSize: 11 }}>({server.group})</span>}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
