import React from 'react';
import {
  Activity,
  Bell,
  FileText,
  Server,
  Settings,
} from 'lucide-react';

export interface AdminSubRoute {
  path: string;
  label: string;
  title: string;
}

export interface AdminTopSection {
  key: 'servers' | 'probe' | 'alerts' | 'audit' | 'settings';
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
    label: '探测任务',
    icon: <Activity size={18} />,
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
    key: 'audit',
    path: '/admin/audit',
    matchPrefix: '/admin/audit',
    label: '审计日志',
    icon: <FileText size={18} />,
  },
  {
    key: 'settings',
    path: '/admin/settings/site',
    matchPrefix: '/admin/settings',
    label: '设置',
    icon: <Settings size={18} />,
    children: [
      { path: '/admin/settings/site', label: '站点信息', title: '站点信息' },
      { path: '/admin/settings/agent', label: 'Agent 策略', title: 'Agent 策略' },
      { path: '/admin/settings/data', label: '数据保留', title: '数据保留与持久化' },
      { path: '/admin/settings/account', label: '账号与密码', title: '账号与密码' },
      { path: '/admin/settings/security', label: '安全验证', title: '安全验证' },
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
  if (pathname === '/admin/settings/about') return '关于';
  for (const section of adminSections) {
    const child = section.children?.find(c => pathname === c.path || pathname.startsWith(`${c.path}/`));
    if (child) return child.title;
    if (pathname.startsWith(section.matchPrefix)) return section.label;
  }
  return '管理后台';
}

