-- CF VPS Monitor - Cloudflare D1 主库 (DB) 表结构
-- 存放全部强一致、低频写业务数据：
--   users、settings、agent_policy、clients、enrollment_tokens、ping_tasks、
--   alert_rules、alert_state、audit_logs、meta_cache、schema_meta（建表版本记录）。
-- Worker 首次访问 D1 时会自动执行 worker/src/db/d1/client.ts 中镜像的 D1_SCHEMA_STATEMENTS 建表，改表时需同步更新两处。

CREATE TABLE IF NOT EXISTS clients (
  uuid TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE,
  token_last_used_at TEXT,
  token_last_used_ip TEXT NOT NULL DEFAULT '',
  token_rotated_at TEXT,
  pending_token_hash TEXT UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  cpu_name TEXT NOT NULL DEFAULT '',
  virtualization TEXT NOT NULL DEFAULT '',
  arch TEXT NOT NULL DEFAULT '',
  cpu_cores INTEGER NOT NULL DEFAULT 0,
  os TEXT NOT NULL DEFAULT '',
  kernel_version TEXT NOT NULL DEFAULT '',
  gpu_name TEXT NOT NULL DEFAULT '',
  ipv4 TEXT NOT NULL DEFAULT '',
  ipv6 TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  public_remark TEXT NOT NULL DEFAULT '',
  mem_total INTEGER NOT NULL DEFAULT 0,
  swap_total INTEGER NOT NULL DEFAULT 0,
  disk_total INTEGER NOT NULL DEFAULT 0,
  version TEXT NOT NULL DEFAULT '',
  price REAL NOT NULL DEFAULT 0,
  billing_cycle INTEGER NOT NULL DEFAULT 0,
  auto_renewal INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT '$',
  expired_at TEXT,
  "group" TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  traffic_limit INTEGER NOT NULL DEFAULT 0,
  traffic_limit_type TEXT NOT NULL DEFAULT 'sum',
  traffic_reset_day INTEGER NOT NULL DEFAULT 1 CHECK (traffic_reset_day BETWEEN 1 AND 31),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_clients_sort_order ON clients(sort_order, name);

CREATE TABLE IF NOT EXISTS enrollment_tokens (
  token_hash TEXT PRIMARY KEY,
  client TEXT NOT NULL REFERENCES clients(uuid) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS ping_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  clients TEXT NOT NULL DEFAULT '[]',
  all_clients INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL DEFAULT 'icmp',
  target TEXT NOT NULL,
  interval_sec INTEGER NOT NULL DEFAULT 60,
  timeout_ms INTEGER NOT NULL DEFAULT 1000 CHECK (timeout_ms BETWEEN 100 AND 5000),
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_ping_tasks_sort_order ON ping_tasks(sort_order, id);

CREATE TABLE IF NOT EXISTS users (
  uuid TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  passwd TEXT NOT NULL,
  session_version INTEGER NOT NULL DEFAULT 1,
  password_changed_at TEXT,
  totp_secret_enc TEXT,
  totp_enabled_at TEXT,
  totp_last_used_step INTEGER NOT NULL DEFAULT -1,
  recovery_code_hashes TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('site_title', 'CF VPS Monitor'),
  ('site_description', '服务器监控探针'),
  ('record_enabled', 'true'),
  ('record_preserve_time', '168'),
  ('ping_record_preserve_time', '168'),
  ('rollup_preserve_time', '750'),
  ('audit_log_preserve_time', '750'),
  ('notification_method', 'telegram'),
  ('turnstile_enabled', 'false'),
  ('turnstile_site_key', ''),
  ('turnstile_secret_key', ''),
  ('telegram_bot_token', ''),
  ('telegram_chat_id', '');

CREATE TABLE IF NOT EXISTS agent_policy (
  scope TEXT NOT NULL CHECK (scope IN ('global', 'server')),
  scope_id TEXT NOT NULL DEFAULT '',
  patch TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (scope, scope_id)
);

CREATE TABLE IF NOT EXISTS alert_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('offline', 'expiry', 'load', 'ip_change')),
  name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  scope TEXT NOT NULL DEFAULT '{"mode":"all","ids":[]}',
  params TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS alert_state (
  rule_id INTEGER NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  client TEXT NOT NULL,
  last_notified TEXT,
  state TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (rule_id, client)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  user TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL DEFAULT 'info'
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_time ON audit_logs(time);

CREATE TABLE IF NOT EXISTS meta_cache (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS traffic_daily (
  client TEXT NOT NULL,
  day TEXT NOT NULL,
  up INTEGER NOT NULL DEFAULT 0,
  down INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (client, day)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS traffic_counter_state (
  client TEXT PRIMARY KEY,
  scope TEXT NOT NULL DEFAULT '',
  boot INTEGER NOT NULL DEFAULT 0,
  interfaces_json TEXT NOT NULL DEFAULT '{}',
  last_ts INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
