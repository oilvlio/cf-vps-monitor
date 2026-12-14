type HeaderReader = {
  req: {
    header(name: string): string | undefined;
  };
};

/** Canonical abuse-control identity: IPv6 privacy addresses share a /64. */
export function normalizeRateLimitIp(value: string): string {
  const ip = value.trim().toLowerCase();
  if (!ip.includes(':')) return ip || 'unknown';
  // 已经是归一化结果（xxxx:xxxx:xxxx:xxxx::/64）时原样返回：重复归一化必须是幂等的，
  // 否则调用链上多一层归一化就会把它变成 'unknown'，所有人共用一个限流桶。
  if (/^[0-9a-f]{1,4}(:[0-9a-f]{1,4}){3}::\/64$/.test(ip)) return ip;
  try {
    const canonical = new URL(`http://[${ip.replace(/^\[|\]$/g, '')}]/`).hostname.slice(1, -1);
    const [left, right = ''] = canonical.split('::');
    const head = left ? left.split(':') : [];
    const tail = right ? right.split(':') : [];
    const parts = canonical.includes('::') ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
    if (parts.slice(0, 5).every(part => parseInt(part, 16) === 0) && parseInt(parts[5], 16) === 65535) {
      return parts.slice(6).flatMap(part => [parseInt(part, 16) >> 8, parseInt(part, 16) & 255]).join('.');
    }
    return `${parts.slice(0, 4).map(part => parseInt(part, 16).toString(16)).join(':')}::/64`;
  } catch { return 'unknown'; }
}

/** 限流用的客户端标识：IPv6 归一到 /64，IPv4-mapped 还原成 IPv4。不要把它用于审计或展示。 */
export function getRateLimitClientIp(c: HeaderReader, fallback = 'unknown'): string {
  return normalizeRateLimitIp(getCloudflareClientIp(c, fallback));
}

export function getCloudflareClientIp(c: HeaderReader, fallback = 'unknown'): string {
  const ip = (c.req.header('CF-Connecting-IP') || '').trim();
  return (ip || fallback).slice(0, 128);
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map(part => Number(part));
  return nums.every(num => Number.isInteger(num) && num >= 0 && num <= 255) ? nums : null;
}

/** 把 IPv6 展开成 8 个 16 位 hextet；带 zone id 的地址先去掉 %scope。`::` 只允许出现一次。 */
function parseIpv6Hextets(value: string): number[] | null {
  const ip = value.replace(/%.*$/, '');
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(':');
    const parsed = groups.map(group => (/^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN));
    return parsed.some(number => !Number.isFinite(number)) ? null : parsed;
  };
  const head = parsePart(halves[0]);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parsePart(halves[1]);
  if (!tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function ipv4FromHextets(parts: number[], offset: number): string {
  return [parts[offset] >> 8, parts[offset] & 255, parts[offset + 1] >> 8, parts[offset + 1] & 255].join('.');
}

export function isPublicIpAddress(value: string): boolean {
  const ip = value.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!ip) return false;
  const v4 = parseIpv4(ip);
  if (v4) {
    const [a, b, c] = v4;
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (!ip.includes(':')) return false;
  const mappedIpv4 = ip.match(/(?:^|:)ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)?.[1];
  if (mappedIpv4) return isPublicIpAddress(mappedIpv4);

  const hextets = parseIpv6Hextets(ip);
  if (!hextets) return false;

  // IPv4 兼容/映射地址（如 ::ffff:7f00:1）按内嵌的 IPv4 判定。
  if (hextets.slice(0, 5).every(part => part === 0) && (hextets[5] === 0 || hextets[5] === 0xffff)) {
    return isPublicIpAddress(ipv4FromHextets(hextets, 6));
  }

  const firstHextet = hextets[0];
  // 6to4（2002::/16）内嵌 IPv4：不能因为前缀看起来像公网就放过 2002:0a00::。
  if (firstHextet === 0x2002) {
    return isPublicIpAddress(ipv4FromHextets(hextets, 1));
  }
  // Teredo（2001:0000::/32）最后 32 位是取反的客户端 IPv4；私网客户端同样不是公网地址。
  if (firstHextet === 0x2001 && hextets[1] === 0) {
    const client = ipv4FromHextets(hextets.map(part => part ^ 0xffff), 6);
    return isPublicIpAddress(client);
  }

  return !(
    ip === '::' ||
    ip === '::1' ||
    (firstHextet & 0xfe00) === 0xfc00 ||
    (firstHextet & 0xffc0) === 0xfe80 ||
    (firstHextet & 0xff00) === 0xff00 ||
    ip.startsWith('2001:db8:')
  ) && firstHextet >= 0x2000 && firstHextet <= 0x3fff;
}
