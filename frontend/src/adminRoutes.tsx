import React from 'react';
import {
  Activity,
  Bell,
  FileText,
  Globe,
  Server,
  Shield,
} from 'lucide-react';

export interface AdminSubRoute {
  path: string;
  label: string;
  title: string;
}

export interface AdminTopSection {
  key: 'servers' | 'probe' | 'alerts' | 'account' | 'audit' | 'site';
  path: string;
  matchPrefix: string;
  label: string;
  icon: React.ReactNode;
  children?: AdminSubRoute[];
}

export const adminSections: AdminTopSection[] = [
  {
    key: 'servers',
    path: '/admin/servers',
    matchPrefix: '/admin/servers',
    label: '服务器',
    icon: <Server size={18} />,
  },
  {
    key: 'probe',
    path: '/admin/probe/tasks',
    matchPrefix: '/admin/probe',
    label: '探测与数据',
    icon: <Activity size={18} />,
    children: [
      { path: '/admin/probe/tasks', label: '探测任务', title: '探测任务' },
      { path: '/admin/probe/policy', label: '运行策略', title: '探针运行策略' },
      { path: '/admin/probe/data', label: '数据保留', title: '数据保留与持久化' },
    ],
  },
  {
    key: 'alerts',
    path: '/admin/alerts/rules',
    matchPrefix: '/admin/alerts',
    label: '通知',
    icon: <Bell size={18} />,
    children: [
      { path: '/admin/alerts/rules', label: '通知规则', title: '通知规则' },
      { path: '/admin/alerts/channels', label: '通知渠道', title: '通知渠道' },
    ],
  },
  {
    key: 'account',
    path: '/admin/account',
    matchPrefix: '/admin/account',
    label: '账户与安全',
    icon: <Shield size={18} />,
  },
  {
    key: 'audit',
    path: '/admin/audit',
    matchPrefix: '/admin/audit',
    label: '审计日志',
    icon: <FileText size={18} />,
  },
  {
    key: 'site',
    path: '/admin/site/general',
    matchPrefix: '/admin/site',
    label: '站点',
    icon: <Globe size={18} />,
    children: [
      { path: '/admin/site/general', label: '站点信息', title: '站点信息' },
      { path: '/admin/site/themes', label: '主题管理', title: '主题管理' },
      { path: '/admin/site/about', label: '关于', title: '关于' },
    ],
  },
];

export const adminChunkLoaders = {
  layout: () => import('./pages/admin/AdminLayout'),
  serversList: () => import('./features/servers/ServersListPage'),
  agentTasks: () => import('./pages/admin/PingTasks'),
  agentPolicy: () => import('./features/agent/AgentPolicyPage'),
  siteData: () => import('./features/site/SiteDataPage'),
  alertRules: () => import('./features/alerts/AlertRulesPage'),
  alertChannels: () => import('./features/alerts/AlertChannelsPage'),
  siteGeneral: () => import('./features/site/SiteGeneralPage'),
  themes: () => import('./pages/admin/Themes'),
  systemAccount: () => import('./pages/admin/Account'),
  systemAudit: () => import('./pages/admin/AuditLogs'),
  systemAbout: () => import('./pages/admin/About'),
};

export function preloadAdminRouteChunks() {
  for (const loader of Object.values(adminChunkLoaders)) {
    void loader();
  }
}

export function findActiveAdminSection(pathname: string): AdminTopSection | undefined {
  if (pathname === '/admin' || pathname === '/admin/') return adminSections[0];
  return adminSections.find(section => pathname.startsWith(section.matchPrefix));
}

export function getAdminPageTitle(pathname: string): string {
  if (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin/servers') return '服务器';
  for (const section of adminSections) {
    const child = section.children?.find(c => pathname === c.path || pathname.startsWith(`${c.path}/`));
    if (child) return child.title;
    if (pathname.startsWith(section.matchPrefix)) return section.label;
  }
  return '管理后台';
}

export function getAdminBreadcrumbs(pathname: string): Array<{ label: string; path?: string }> {
  const section = findActiveAdminSection(pathname);
  if (!section) return [{ label: '管理后台' }];
  const child = section.children?.find(c => pathname === c.path || pathname.startsWith(`${c.path}/`));
  if (child) {
    return [
      { label: section.label, path: section.path },
      { label: child.label },
    ];
  }
  return [{ label: section.label }];
}
