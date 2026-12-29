type StructuredAuditDetail = {
  summary?: unknown;
};

function readStructuredAuditDetail(detail: string): StructuredAuditDetail | null {
  const trimmed = detail.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as StructuredAuditDetail
      : null;
  } catch {
    return null;
  }
}

export function getAuditLogDetailText(detail: unknown) {
  if (typeof detail !== 'string') return '-';
  const trimmed = detail.trim();
  if (!trimmed) return '-';
  const structured = readStructuredAuditDetail(trimmed);
  return typeof structured?.summary === 'string' && structured.summary.trim()
    ? structured.summary.trim()
    : trimmed;
}

export function getAuditLogRawDetailText(detail: unknown) {
  return typeof detail === 'string' && detail.trim() ? detail.trim() : '-';
}

function findJsonValueEnd(text: string, start: number) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{' || char === '[') {
      depth += 1;
    } else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// 审计详情里的 JSON 常常是一整行，拖动选择时容易一次选中整段；展示前展开成多行。
function prettyPrintEmbeddedJson(text: string) {
  let result = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char !== '{' && char !== '[') {
      result += char;
      index += 1;
      continue;
    }
    const end = findJsonValueEnd(text, index);
    if (end < 0) {
      result += char;
      index += 1;
      continue;
    }
    const candidate = text.slice(index, end + 1);
    try {
      const pretty = JSON.stringify(JSON.parse(candidate), null, 2);
      result = result.replace(/[ \t]+$/, '');
      if (result && !result.endsWith('\n')) result += '\n';
      result += pretty;
      index = end + 1;
      if (index < text.length) {
        result += '\n';
        while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index += 1;
      }
    } catch {
      result += char;
      index += 1;
    }
  }
  return result;
}

function formatAuditLogJsonText(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return text;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      // 不是完整 JSON 时继续按文本里的 JSON 片段处理。
    }
  }
  return prettyPrintEmbeddedJson(text);
}

export function formatAuditLogDetailText(detail: unknown) {
  return formatAuditLogJsonText(getAuditLogDetailText(detail));
}

export function formatAuditLogRawDetailText(detail: unknown) {
  return formatAuditLogJsonText(getAuditLogRawDetailText(detail));
}


export interface AuditDetailField {
  label: string;
  value: string;
}

const FIELD_LABELS: Record<string, string> = {
  removed: '已删除',
  missing: '未找到',
  deleted_records: '清理的记录',
  name: '名称',
  type: '类型',
  target: '目标',
  interval_sec: '间隔（秒）',
  timeout_ms: '超时（毫秒）',
  scope: '范围',
  username: '用户名',
  ip: 'IP',
  reason: '原因',
};

const REASON_LABELS: Record<string, string> = {
  invalid_password: '密码错误',
  unknown_user: '用户不存在',
  invalid_mfa: '动态验证码错误',
  invalid_mfa_step_up: '二次验证失败',
  invalid_mfa_setup_password: '绑定时密码错误',
  invalid_mfa_enrollment_code: '绑定验证码错误',
};

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function toFields(record: Record<string, unknown>, prefix = ''): AuditDetailField[] {
  return Object.entries(record).map(([key, value]) => ({
    label: prefix + (FIELD_LABELS[key] ?? key),
    value: key === 'reason' ? REASON_LABELS[String(value)] ?? String(value)
      : value && typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value),
  }));
}

/** 把审计详情拆成列表用的一行摘要和详情弹窗用的字段。 */
export function describeAuditDetail(detail: unknown, names: ReadonlyMap<string, string> = new Map()) {
  const raw = getAuditLogRawDetailText(detail);
  const named = (text: string) => text.replace(UUID_PATTERN, (id) => names.get(id) ?? id.slice(0, 8));
  const json = parseObject(raw);

  if (json) {
    const task = json.task as Record<string, unknown> | undefined;
    if (task && typeof task === 'object') {
      const previous = json.previous as Record<string, unknown> | undefined;
      return {
        summary: `${String(json.event ?? '探测任务')}：${String(task.name ?? '')}`,
        fields: [...toFields(task), ...(previous ? toFields(previous, '修改前') : [])],
      };
    }
    if (typeof json.reason === 'string') {
      return {
        summary: `${String(json.username ?? '')}：${REASON_LABELS[json.reason] ?? json.reason}（${String(json.ip ?? '')}）`,
        fields: toFields(json),
      };
    }
    return { summary: named(getAuditLogDetailText(detail)), fields: toFields(json) };
  }

  const [head = '', ...rest] = raw.split(/;\s*/);
  const fields: AuditDetailField[] = [];
  let summary = head.replace(/客户端/g, '服务器');

  const embedded = summary.match(/^(.*?)[:：]\s*(\{.*\})$/);
  const embeddedJson = embedded && parseObject(embedded[2]);
  const list = summary.match(/^(.*?)[:：]\s*([\w-]+(?:,[\w-]+)+)$/);
  if (embedded && embeddedJson) {
    summary = embedded[1];
    fields.push(...toFields(embeddedJson));
  } else if (list) {
    const items = list[2].split(',');
    summary = `${list[1]}（${items.length} 项）`;
    fields.push({ label: '对象', value: items.map(named).join('\n') });
  }

  for (const part of rest) {
    const pair = part.match(/^([^:=：]+?)\s*[:=：]\s*(.*)$/);
    if (!pair) {
      fields.push({ label: '说明', value: named(part) });
      continue;
    }
    const nested = parseObject(pair[2]);
    fields.push({
      label: FIELD_LABELS[pair[1]] ?? pair[1],
      value: nested ? JSON.stringify(nested, null, 2) : named(pair[2]) || '无',
    });
  }

  return { summary: named(summary), fields };
}
