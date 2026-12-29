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

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

// 通知类日志只留「谁、多久」；规则名、上报时间、累计时长等进详情。
const NOTIFY_SUMMARIES: Array<[RegExp, (m: RegExpMatchArray) => string]> = [
  [/^已发送离线告警 \[.*?\]: (.+?)，离线 (\d+ 分钟)/, (m) => `${m[1]} · 离线 ${m[2]}`],
  [/^已发送恢复上线: (.+?)，离线 (\d+ 分钟)后恢复上线/, (m) => `${m[1]} · 离线 ${m[2]}`],
  [/^已发送到期提醒: (.+) - (-?\d+) 天$/, (m) => `${m[1]} · 剩余 ${m[2]} 天`],
  [/^已发送负载告警: (.+) - (.+)$/, (m) => `${m[1]} · ${m[2]}`],
  [/^IP 变更: (\S+) /, (m) => m[1]!],
];

/** 列表里的一行摘要。完整内容只在详情里看。 */
export function summarizeAuditDetail(detail: unknown, names: ReadonlyMap<string, string> = new Map()) {
  const raw = getAuditLogRawDetailText(detail);
  const named = (text: string) => text.replace(UUID_PATTERN, (id) => names.get(id) ?? id.slice(0, 8));

  for (const [pattern, format] of NOTIFY_SUMMARIES) {
    const match = raw.match(pattern);
    if (match) return format(match);
  }

  const json = readStructuredAuditDetail(raw) as Record<string, unknown> | null;
  if (json) {
    const task = json.task as { name?: unknown } | undefined;
    if (task?.name) return String(task.name);
    if (typeof json.username === 'string') return `${json.username}（${String(json.ip ?? '')}）`;
  }

  const head = named(getAuditLogDetailText(detail).split(/;|: \{/)[0]!.replace(/客户端/g, '服务器'));
  const list = head.match(/^(.*?)[:：]\s*[^,:：]+((?:,[^,]+)+)$/);
  return list ? `${list[1]}（${list[2]!.split(',').length} 项）` : head;
}
