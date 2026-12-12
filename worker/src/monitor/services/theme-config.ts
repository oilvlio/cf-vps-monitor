/** 主题配置的读取与校验（/api/themes/:short/config 的数据层）。 */
import * as db from '../../db/queries';
import { TtlCache } from '../cache/ttl-cache';
import { recordOrNull } from './json';
import {
  THIRD_PARTY_THEME_SETTING_KEY,
  parseThirdPartyThemeSettings,
  parseThemeUrl,
  fetchPublishedThemeFile,
  fetchThemeFile,
} from '../../utils/third-party-theme';

// Keep the native monitor theme-settings budget compatible with the monitor
// contract route, while applying it both to the wire body and serialized value.
export const THEME_CONFIG_MAX_BYTES = 64 * 1024;
export const THEME_CONFIG_SETTING_PREFIX = 'monitor_theme_config:';

const ACTIVE_HOSTED_THEME_CACHE_MS = 60_000;
const activeHostedThemeShortCache = new TtlCache<string | null>(ACTIVE_HOSTED_THEME_CACHE_MS, 8);

export function clearActiveHostedThemeShortCache(): void {
  activeHostedThemeShortCache.clear();
}

/** 返回当前启用的第三方托管主题 short；未启用或无 manifest 时返回 null。 */
export async function activeHostedThemeShort(database: db.QueryDatabase): Promise<string | null> {
  const raw = await db.getSetting(database, THIRD_PARTY_THEME_SETTING_KEY);
  const settings = parseThirdPartyThemeSettings(raw);
  const theme = settings.enabled ? parseThemeUrl(settings.theme_url, settings.sha256) : null;
  if (!theme) return null;

  const cacheKey = `${theme.rawBase}|${theme.sha256 || ''}`;
  const cached = activeHostedThemeShortCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const response = theme.repository
    ? await fetchPublishedThemeFile(theme, 'theme.json', 'application/json', 60)
    : await fetchThemeFile(`${theme.rawBase}/theme.json`, `${theme.cacheBase}/theme.json`, 'application/json', 60);
  if (response.status === 404) {
    activeHostedThemeShortCache.set(cacheKey, null);
    return null;
  }
  if (!response.ok) throw new Error('Hosted theme manifest unavailable');
  const manifest = recordOrNull(await response.json());
  const short = typeof manifest?.short === 'string' && manifest.short ? manifest.short : null;
  activeHostedThemeShortCache.set(cacheKey, short);
  return short;
}

/** Built-in monitor theme and the enabled hosted Monitor page are configurable. */
export async function isConfigurableTheme(database: db.QueryDatabase, short: string): Promise<boolean> {
  if (short === 'monitor') return true;
  const settings = parseThirdPartyThemeSettings(await db.getSetting(database, THIRD_PARTY_THEME_SETTING_KEY));
  const theme = settings.enabled ? parseThemeUrl(settings.theme_url, settings.sha256) : null;
  if (!theme) return false;
  const response = theme.repository
    ? await fetchPublishedThemeFile(theme, 'theme.json', 'application/json', 60)
    : await fetchThemeFile(`${theme.rawBase}/theme.json`, `${theme.cacheBase}/theme.json`, 'application/json', 60);
  if (response.status === 404) return false;
  if (!response.ok) throw new Error('Hosted theme manifest unavailable');
  const manifest = recordOrNull(await response.json());
  return manifest?.short === short;
}

/**
 * 读取主题配置。数据库错误必须向上抛：调用方要把它和“没有配置”区分开，
 * 否则一次读失败会被当成空配置返回，管理页再保存就会覆盖掉已存的值。
 * 只有“确实没有存过”与“存的内容不是合法对象”才回退到默认配置。
 */
export async function loadThemeConfig(
  database: db.QueryDatabase,
  short: string,
): Promise<Record<string, unknown>> {
  const saved = await db.getSetting(database, `${THEME_CONFIG_SETTING_PREFIX}${short}`);
  if (saved !== null && saved !== '') {
    try {
      const config = recordOrNull(JSON.parse(saved));
      if (config && new TextEncoder().encode(JSON.stringify(config)).byteLength <= THEME_CONFIG_MAX_BYTES) {
        return config;
      }
    } catch {
      // Ignore malformed stored values and return an empty config.
    }
  }
  return {};
}
