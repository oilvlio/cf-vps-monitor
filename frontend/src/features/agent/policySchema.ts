export type PolicySource = 'default' | 'global' | 'server';

export type PolicyKey =
  | 'report.activeIntervalSec'
  | 'report.idleIntervalSec'
  | 'ping.intervalSec'
  | 'publicIp.probe'
  | 'publicIp.okTtlSec'
  | 'publicIp.retryTtlSec'
  | 'publicIp.v4Urls'
  | 'publicIp.v6Urls'
  | 'runtime.reconnectSec'
  | 'runtime.logLevel'
  | 'geoip.enabled'
  | 'geoip.url'
  | 'viewer.holdSec';

export interface PolicyFieldMeta {
  key: PolicyKey;
  group: 'report' | 'ping' | 'publicIp' | 'runtime' | 'geoip' | 'viewer';
  label: string;
  hint: string;
  type: 'integer' | 'number' | 'enum' | 'string_list' | 'boolean' | 'url_template';
  defaultValue: unknown;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: Array<{ value: string; label: string }>;
  globalOnly?: boolean;
}

export const POLICY_FIELDS: PolicyFieldMeta[] = [
  {
    key: 'report.activeIntervalSec',
    group: 'report',
    label: '活跃上报间隔',
    hint: '有观看连接时 Agent 的采样、上报间隔；首页也按此间隔合并推送更新。最低 1 秒，每档 0.5 秒，不改变历史落库间隔。',
    type: 'number',
    defaultValue: 3,
    min: 1,
    max: 300,
    step: 0.5,
    unit: '秒',
    globalOnly: true,
  },
  {
    key: 'report.idleIntervalSec',
    group: 'report',
    label: '空闲上报间隔',
    hint: '无观看连接时 Agent 的上报间隔，同时作为历史记录落库的最小节流间隔。',
    type: 'integer',
    defaultValue: 120,
    min: 60,
    max: 3600,
    unit: '秒',
  },
  {
    key: 'viewer.holdSec',
    group: 'viewer',
    label: '观看保持时长',
    hint: '最后一个观看连接离开后，继续保持活跃上报的宽限时间（10 ~ 120 秒，仅全局）。',
    type: 'integer',
    defaultValue: 120,
    min: 10,
    max: 120,
    unit: '秒',
    globalOnly: true,
  },
  {
    key: 'ping.intervalSec',
    group: 'ping',
    label: '延迟探测间隔',
    hint: 'Agent 执行延迟任务并批量上报结果的周期。',
    type: 'integer',
    defaultValue: 120,
    min: 60,
    max: 3600,
    unit: '秒',
  },
  {
    key: 'publicIp.probe',
    group: 'publicIp',
    label: '公网 IP 探测模式',
    hint: 'auto 会在出站为私网 IP 或仅拿到单栈时自动探测；若节点命中已启用的 IP 变更通知规则，auto 会被强制提升为开启。',
    type: 'enum',
    defaultValue: 'auto',
    options: [
      { value: 'auto', label: '自动 (auto)' },
      { value: 'on', label: '强制开启 (on)' },
      { value: 'off', label: '关闭 (off)' },
    ],
  },
  {
    key: 'publicIp.okTtlSec',
    group: 'publicIp',
    label: '探测成功缓存',
    hint: '单栈公网 IP 探测成功后的本地缓存有效期（仅全局）。',
    type: 'integer',
    defaultValue: 300,
    min: 60,
    max: 86400,
    unit: '秒',
    globalOnly: true,
  },
  {
    key: 'publicIp.retryTtlSec',
    group: 'publicIp',
    label: '探测失败重试间隔',
    hint: '单栈探测失败后的退避重试间隔，互不阻塞另一栈（仅全局）。',
    type: 'integer',
    defaultValue: 30,
    min: 5,
    max: 3600,
    unit: '秒',
    globalOnly: true,
  },
  {
    key: 'publicIp.v4Urls',
    group: 'publicIp',
    label: 'IPv4 探测地址列表',
    hint: '每行或逗号分隔一个 URL，按顺序尝试，单个请求独立超时。',
    type: 'string_list',
    defaultValue: ['https://api.ipify.org', 'https://ipv4.icanhazip.com'],
  },
  {
    key: 'publicIp.v6Urls',
    group: 'publicIp',
    label: 'IPv6 探测地址列表',
    hint: '每行或逗号分隔一个 URL，按顺序尝试，单个请求独立超时。',
    type: 'string_list',
    defaultValue: ['https://api6.ipify.org', 'https://ipv6.icanhazip.com'],
  },
  {
    key: 'runtime.reconnectSec',
    group: 'runtime',
    label: '断线重连间隔',
    hint: 'Agent WebSocket 断开后重连的等待时间（仅全局）。',
    type: 'integer',
    defaultValue: 5,
    min: 1,
    max: 300,
    unit: '秒',
    globalOnly: true,
  },
  {
    key: 'runtime.logLevel',
    group: 'runtime',
    label: '运行日志等级',
    hint: '动态下发给 Agent 的日志级别（仅全局）。',
    type: 'enum',
    defaultValue: 'info',
    options: [
      { value: 'debug', label: 'debug' },
      { value: 'info', label: 'info' },
      { value: 'warn', label: 'warn' },
      { value: 'error', label: 'error' },
    ],
    globalOnly: true,
  },
  {
    key: 'geoip.enabled',
    group: 'geoip',
    label: '启用 GeoIP 归属地解析',
    hint: '根据节点公网 IP 自动识别国家/地区旗帜（仅全局）。',
    type: 'boolean',
    defaultValue: true,
    globalOnly: true,
  },
  {
    key: 'geoip.url',
    group: 'geoip',
    label: 'GeoIP 查询模板',
    hint: '支持 {ip} 占位符的 HTTP(S) 接口模板（仅全局）。',
    type: 'url_template',
    defaultValue: 'https://get.geojs.io/v1/ip/geo/{ip}.json',
    globalOnly: true,
  },
];
