export function formatBillingCycle(cycle?: number): string {
  const value = Number(cycle);
  if (!Number.isFinite(value) || value === 0) return '';
  if (value === -1) return '一次性';
  if (value === 1) return '天';
  if (value === 7) return '周';
  if (value >= 27 && value <= 32) return '月';
  if (value >= 87 && value <= 95) return '季';
  if (value >= 175 && value <= 185) return '半年';
  if (value >= 360 && value <= 370) return '年';
  if (value >= 720 && value <= 750) return '两年';
  if (value >= 1080 && value <= 1150) return '三年';
  if (value >= 1800 && value <= 1850) return '五年';
  return `${value}天`;
}

export function getExpiryInfo(expired_at?: string | number | null, nowMs = Date.now()): { label: string; color: 'gray' | 'red' | 'green' | 'yellow' } {
  if (!expired_at) return { label: '', color: 'gray' };
  const expiredTime = new Date(expired_at).getTime();
  if (!Number.isFinite(expiredTime)) return { label: '', color: 'gray' };

  const diffDays = Math.ceil((expiredTime - nowMs) / (1000 * 60 * 60 * 24));
  if (diffDays <= 0) return { label: '已到期', color: 'red' };
  if (diffDays > 36500) return { label: '长期', color: 'green' };
  if (diffDays > 30) return { label: `剩 ${diffDays}天`, color: 'green' };
  if (diffDays >= 7) return { label: `剩 ${diffDays}天`, color: 'yellow' };
  return { label: `剩 ${diffDays}天`, color: 'red' };
}

// 首页卡片的剩余天数（只返回数值部分，「剩余」标签由卡片自己渲染）：
// 「N天」/「已到期」/「长期」；没设置到期时间返回空串。
export function getExpiryRemaining(expired_at?: string | number | null, nowMs = Date.now()): { value: string; color: 'green' | 'yellow' | 'red' | 'gray' } {
  if (!expired_at) return { value: '', color: 'gray' };
  const expiredTime = new Date(expired_at).getTime();
  if (!Number.isFinite(expiredTime)) return { value: '', color: 'gray' };

  const diffDays = Math.ceil((expiredTime - nowMs) / (1000 * 60 * 60 * 24));
  if (diffDays <= 0) return { value: '已到期', color: 'red' };
  if (diffDays > 36500) return { value: '长期', color: 'green' };
  const value = `${diffDays}天`;
  if (diffDays > 30) return { value, color: 'green' };
  if (diffDays >= 7) return { value, color: 'yellow' };
  return { value, color: 'red' };
}

