/**
 * 第三方 Monitor 主题运行时辅助：仅保留构建产物 `/` 标题注入所需工具。
 */

export const THIRD_PARTY_THEME_PREFIX = '/mt/';

export function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function injectTitle(html: string, title: string): string {
  const safeTitle = escapeHtml(title);
  if (/<title>.*?<\/title>/is.test(html)) {
    return html.replace(/<title>.*?<\/title>/is, `<title>${safeTitle}</title>`);
  }
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `<title>${safeTitle}</title>\n</head>`);
  }
  return `<title>${safeTitle}</title>\n${html}`;
}

export function readThemeVersion(html: string): string {
  const match = html.match(/<meta\b[^>]*name\s*=\s*["']theme-version["'][^>]*content\s*=\s*["']([^"']*)["']/i);
  return match?.[1]?.trim() || '';
}
