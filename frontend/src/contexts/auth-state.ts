export interface User {
  uuid: string;
  username: string;
}

// 登录态缓存键：AuthContext 写入，App 用它判断是否值得预取后台路由。
export const AUTH_USER_STORAGE_KEY = 'cf_monitor_user';

export function normalizeAuthUser(value: unknown): User | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const uuid = typeof record.uuid === 'string' ? record.uuid.trim() : '';
  const username = typeof record.username === 'string' ? record.username.trim() : '';
  return uuid && username ? { uuid, username } : null;
}

export function shouldClearAuthForStatus(status: number): boolean {
  return status === 401 || status === 403;
}

export function shouldCheckAdminSessionOnLoad(pathname: string): boolean {
  // 只有管理端页面需要确认管理员会话；公开页使用本地缓存即可，
  // 避免每次进入首页/登录页都打一次 /api/me。
  return pathname === '/admin' || pathname.startsWith('/admin/');
}
