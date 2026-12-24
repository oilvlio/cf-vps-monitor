// Keep notification credentials encrypted independently of MFA's key domain.
const PREFIX = 'enc:settings:v1:';
export type SettingsSecretEnv = { SETTINGS_ENCRYPTION_KEY?: string };
const SECRET_KEYS = new Set([
  'turnstile_secret_key',
  'telegram_bot_token', 'telegram_chat_id', 'webhook_url', 'webhook_secret',
  'webhook_password', 'webhook_headers_json', 'webhook_body_template', 'webhook_username',
]);
const encoder = new TextEncoder();

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function decode(text: string): Uint8Array {
  return Uint8Array.from(atob(text), c => c.charCodeAt(0));
}

async function key(env: SettingsSecretEnv, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const secret = env.SETTINGS_ENCRYPTION_KEY?.trim() || '';
  if (encoder.encode(secret).byteLength < 32) throw new Error('SETTINGS_ENCRYPTION_KEY must be at least 32 bytes');
  const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256',
    salt: encoder.encode('cf-vps-monitor/settings/v1'), info: encoder.encode('notification-credentials') },
  material, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

export async function encryptSetting(name: string, value: string, env: SettingsSecretEnv): Promise<string> {
  if (!SECRET_KEYS.has(name) || !value) return value;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
    additionalData: encoder.encode(name), tagLength: 128 }, await key(env, 'encrypt'), encoder.encode(value));
  return `${PREFIX}${encode(iv)}:${encode(new Uint8Array(ciphertext))}`;
}

/**
 * 写库前批量加密：只处理凭据键，空值原样保留（表示清空），
 * 已带密文前缀的值不重复加密（例如原样回写已存值）。
 */
export async function encryptSettingsForStorage(
  settings: Record<string, string>,
  env: SettingsSecretEnv,
): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(settings)) {
    result[name] = SECRET_KEYS.has(name) && value && !value.startsWith(PREFIX)
      ? await encryptSetting(name, value, env)
      : value;
  }
  return result;
}

export async function readSecretSettings(stored: Record<string, string>, env: SettingsSecretEnv): Promise<Record<string, string>> {
  const result = { ...stored };
  for (const [name, value] of Object.entries(stored)) {
    if (!SECRET_KEYS.has(name) || !value || !value.startsWith(PREFIX)) continue;
    try {
      const [ivText, dataText, extra] = value.slice(PREFIX.length).split(':');
      const iv = decode(ivText);
      if (iv.length !== 12 || !dataText || extra) throw new Error();
      const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv,
        additionalData: encoder.encode(name), tagLength: 128 }, await key(env, 'decrypt'), decode(dataText));
      result[name] = new TextDecoder().decode(plaintext);
    } catch {
      // Never pass ciphertext or cryptographic details to transport/logging.
      throw new Error('Stored notification credential could not be decrypted');
    }
  }
  return result;
}
