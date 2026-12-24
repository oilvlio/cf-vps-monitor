/** 主题配置的读取与校验（/api/themes/:short/config 的数据层）。 */
import * as db from '../../db/queries';
import { recordOrNull } from './json';

// Keep the native monitor theme-settings budget compatible with the monitor
// contract route, while applying it both to the wire body and serialized value.
export const THEME_CONFIG_MAX_BYTES = 64 * 1024;
export const THEME_CONFIG_SETTING_PREFIX = 'monitor_theme_config:';

const hostedThemeShortCache = new WeakMap<object, Promise<string | null>>();

/** 返回当前打包的第三方托管主题 short；未打包或无 manifest 时返回 null。 */
export async function activeHostedThemeShort(assets?: Fetcher, force = false): Promise<string | null> {
  if (!assets || typeof assets.fetch !== 'function') return null;

  const key = assets as unknown as object;
  if (force) hostedThemeShortCache.delete(key);
  let pending = hostedThemeShortCache.get(key);
  if (!pending) {
    pending = (async () => {
      const response = await assets.fetch(new Request('https://assets.local/mt/theme.json'));
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('Hosted theme manifest unavailable');
      const contentType = response.headers.get('content-type')?.toLowerCase() || '';
      if (contentType && !contentType.includes('application/json')) return null;
      const manifest = recordOrNull(await response.json().catch(() => null));
      return typeof manifest?.short === 'string' && manifest.short ? manifest.short : null;
    })().catch((error) => {
      hostedThemeShortCache.delete(key);
      throw error;
    });
    hostedThemeShortCache.set(key, pending);
  }
  return pending;
}

/** Built-in monitor theme and the bundled hosted Monitor page are configurable. */
export async function isConfigurableTheme(assets: Fetcher | undefined, short: string): Promise<boolean> {
  if (short === 'monitor') return true;
  return (await activeHostedThemeShort(assets, true)) === short;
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
      if (new TextEncoder().encode(saved).byteLength <= THEME_CONFIG_MAX_BYTES) {
        const config = recordOrNull(JSON.parse(saved));
        if (config) return config;
      }
    } catch {
      // Ignore malformed stored values and return an empty config.
    }
  }
  return {};
}
