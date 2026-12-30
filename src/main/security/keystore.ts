import { lookup as dnsLookup } from 'node:dns/promises';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { CustomHeaderMeta, ProviderKeyStatus } from '@shared/types/llm';

/**
 * Abstraction over Electron's `safeStorage` so tests run without Electron runtime
 * and Main can migrate smoothly if Electron introduces async keystore APIs.
 */
export interface SafeStorageBackend {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?: () => string;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SecretVaultStatus {
  encryptedPersistentStorage: boolean;
  backend: string;
  warning: string | null;
}

export interface StoredSecretResult {
  encryptedBlob: Buffer | null;
  maskedValue: string;
  status: ProviderKeyStatus;
  warning?: string;
}

export interface DecryptSecretResult {
  ok: boolean;
  value?: string;
  status: ProviderKeyStatus;
}

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
]);

const SECRET_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'cookie',
  'set-cookie',
]);

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function maskSecretValue(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.length <= 6) {
    return `${trimmed.slice(0, 1)}••••`;
  }
  const prefix = trimmed.includes('-') ? `${trimmed.split('-')[0]}-` : trimmed.slice(0, 3);
  const safePrefix = prefix.length <= 6 ? prefix : trimmed.slice(0, 3);
  const suffix = trimmed.slice(-4);
  return `${safePrefix}••••${suffix}`;
}

export function sanitizeCustomHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
    if (/[\r\n]/.test(key) || /[\r\n]/.test(rawValue)) {
      throw new Error(`Header "${key}" contains illegal CR/LF characters.`);
    }
    cleaned[key] = rawValue.trim();
  }
  return cleaned;
}

export function buildCustomHeadersMeta(
  headers: Record<string, string>,
): CustomHeaderMeta[] {
  return Object.entries(headers).map(([key, value]) => {
    const lower = key.toLowerCase();
    const isSecret =
      SECRET_HEADER_KEYS.has(lower) ||
      lower.includes('token') ||
      lower.includes('secret') ||
      lower.includes('key') ||
      lower.includes('auth');
    return {
      key,
      isSecret,
      maskedValue: isSecret ? maskSecretValue(value) : value,
    };
  });
}

/**
 * Fail-closed SecretVault (#5 P0-1, P0-2):
 * - NEVER silently writes plaintext API keys or secret headers to disk.
 * - Rejects Electron Linux `basic_text` backend.
 * - Falls back to in-memory session storage with a visible UI warning when unavailable.
 * - Catches per-provider decrypt errors (e.g. unsigned macOS CDHash changes) -> `key_unreadable`.
 */
export class SecretVault {
  private readonly backend: SafeStorageBackend;
  private readonly memoryKeys = new Map<string, string>();
  private readonly memoryHeaders = new Map<string, Record<string, string>>();

  constructor(backend: SafeStorageBackend) {
    this.backend = backend;
  }

  getStatus(): SecretVaultStatus {
    const backendName = this.backend.getSelectedStorageBackend?.() ?? 'platform_default';
    if (!this.backend.isEncryptionAvailable()) {
      return {
        encryptedPersistentStorage: false,
        backend: backendName,
        warning: '系统安全存储不可用，API 密钥仅保留在当前会话内存中，重启后需重新填写（禁止明文落盘）。',
      };
    }
    if (backendName === 'basic_text') {
      return {
        encryptedPersistentStorage: false,
        backend: backendName,
        warning: '检测到不安全的 basic_text 密钥后端，已禁用磁盘持久化；密钥仅在当前会话内存中生效。',
      };
    }
    return {
      encryptedPersistentStorage: true,
      backend: backendName,
      warning: null,
    };
  }

  storeApiKey(providerId: string, plainKey: string): StoredSecretResult {
    const trimmed = plainKey.trim();
    if (!trimmed) {
      this.memoryKeys.delete(providerId);
      return { encryptedBlob: null, maskedValue: '', status: 'unset' };
    }
    const status = this.getStatus();
    const maskedValue = maskSecretValue(trimmed);
    if (!status.encryptedPersistentStorage) {
      this.memoryKeys.set(providerId, trimmed);
      return {
        encryptedBlob: null,
        maskedValue,
        status: 'memory_only',
        warning: status.warning ?? undefined,
      };
    }
    this.memoryKeys.delete(providerId);
    const encryptedBlob = this.backend.encryptString(trimmed);
    return {
      encryptedBlob,
      maskedValue,
      status: 'configured',
    };
  }

  readApiKey(providerId: string, encryptedBlob: Buffer | null): DecryptSecretResult {
    const mem = this.memoryKeys.get(providerId);
    if (mem !== undefined) {
      return { ok: true, value: mem, status: 'memory_only' };
    }
    if (!encryptedBlob) {
      return { ok: true, value: undefined, status: 'unset' };
    }
    if (!this.getStatus().encryptedPersistentStorage) {
      return { ok: false, status: 'key_unreadable' };
    }
    try {
      const value = this.backend.decryptString(encryptedBlob);
      return { ok: true, value, status: 'configured' };
    } catch {
      return { ok: false, status: 'key_unreadable' };
    }
  }

  storeCustomHeaders(
    providerId: string,
    rawHeaders: Record<string, string>,
  ): {
    encryptedBlob: Buffer | null;
    meta: CustomHeaderMeta[];
    status: ProviderKeyStatus;
    warning?: string;
  } {
    const sanitized = sanitizeCustomHeaders(rawHeaders);
    const meta = buildCustomHeadersMeta(sanitized);
    if (Object.keys(sanitized).length === 0) {
      this.memoryHeaders.delete(providerId);
      return { encryptedBlob: null, meta: [], status: 'unset' };
    }
    const vaultStatus = this.getStatus();
    if (!vaultStatus.encryptedPersistentStorage) {
      this.memoryHeaders.set(providerId, sanitized);
      return {
        encryptedBlob: null,
        meta,
        status: 'memory_only',
        warning: vaultStatus.warning ?? undefined,
      };
    }
    this.memoryHeaders.delete(providerId);
    const encryptedBlob = this.backend.encryptString(JSON.stringify(sanitized));
    return { encryptedBlob, meta, status: 'configured' };
  }

  readCustomHeaders(
    providerId: string,
    encryptedBlob: Buffer | null,
  ): { ok: boolean; headers?: Record<string, string>; status: ProviderKeyStatus } {
    const mem = this.memoryHeaders.get(providerId);
    if (mem) {
      return { ok: true, headers: { ...mem }, status: 'memory_only' };
    }
    if (!encryptedBlob) {
      return { ok: true, headers: {}, status: 'unset' };
    }
    if (!this.getStatus().encryptedPersistentStorage) {
      return { ok: false, status: 'key_unreadable' };
    }
    try {
      const parsed = JSON.parse(this.backend.decryptString(encryptedBlob)) as Record<string, string>;
      return { ok: true, headers: sanitizeCustomHeaders(parsed), status: 'configured' };
    } catch {
      return { ok: false, status: 'key_unreadable' };
    }
  }

  clearProvider(providerId: string): void {
    this.memoryKeys.delete(providerId);
    this.memoryHeaders.delete(providerId);
  }
}

/**
 * Redact secrets from logs, `pipeline_jobs.error_message`, and `fallback_trace_json`.
 */
export function redactSecrets(input: string): string {
  return input
    // Redact query parameters first so `api_key=` does not consume subsequent `&param=` pairs.
    .replace(/([?&](?:key|api_key|access_token)=)[^&\s"'#]+/gi, '$1[REDACTED]')
    // Redact HTTP Digest Authorization headers (key="val", key2="val2" lists) in linear time.
    .replace(
      /((?:proxy-authorization|authorization)["']?\s*[:=]\s*["']?Digest\s+)[A-Za-z0-9_-]+=(?:"[^"]*"|[^,\s"';}\r\n]+)(?:\s*,\s*[A-Za-z0-9_-]+=(?:"[^"]*"|[^,\s"';}\r\n]+))*/gi,
      '$1[REDACTED]',
    )
    // Redact Authorization / Proxy-Authorization with optional auth scheme (Basic/Bearer/Digest/Token/etc.).
    .replace(
      /((?:proxy-authorization|authorization)["']?\s*[:=]\s*["']?(?:(?:Basic|Bearer|Digest|Token|Negotiate|AWS4-HMAC-SHA256)\s+)?)[^\s"',;}&]+/gi,
      '$1[REDACTED]',
    )
    // Redact standalone Bearer tokens.
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    // Redact API key headers and JSON/form fields (excluding `&` so query strings stay intact).
    .replace(
      /((?:x-api-key|x-goog-api-key|api-key|api_key|apiKey)["']?\s*[:=]\s*["']?)[^\s"',;}&]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /((?:set-cookie|cookie)["']?\s*[:=]\s*["']?)[^\r\n"']+/gi,
      '$1[REDACTED]',
    )
    .replace(/\b(?:sk-[A-Za-z0-9._-]{8,}|AIza[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,})/g, '[REDACTED]');
}

export interface UrlValidationOptions {
  allowInsecureLanHttp?: boolean;
}

export interface UrlValidationResult {
  ok: boolean;
  normalizedOriginUrl?: string;
  error?: string;
}

export interface DnsLookupAddress {
  address: string;
  family?: number;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<DnsLookupAddress[]>;

export interface ProviderUrlValidationOptions {
  /**
   * Explicit local service exemption (e.g. Ollama / LM Studio).
   * When true, permits http: or https: ONLY on exact loopback (127.0.0.1, localhost, ::1).
   * Defaults to false (remote providers require https: and block all loopback/private/metadata IPs).
   */
  isLocal?: boolean;
  /**
   * Optional RFC1918 LAN http/https exemption (D9 / #5 P0-4).
   * Defaults to false. ONLY honored when `isLocal === true && allowInsecureLanHttp === true`.
   * Even when enabled, still strictly blocks 169.254/16, fe80::/10, fc00::/7, 0.0.0.0/8, CGNAT,
   * credentials, query parameters, and fragments.
   */
  allowInsecureLanHttp?: boolean;
}

export interface ProviderUrlDnsValidationOptions extends ProviderUrlValidationOptions {
  dnsLookup?: DnsLookupFn;
}

function defaultDnsLookup(hostname: string, options: { all: true }): Promise<DnsLookupAddress[]> {
  return dnsLookup(hostname, options);
}

function parseIpv4Octets(input: string): [number, number, number, number] | null {
  const parts = input.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function parseIpv6Groups(rawInput: string): number[] | null {
  const cleaned = rawInput.toLowerCase().replace(/^\[|\]$/g, '');
  if (!cleaned || cleaned.includes('%')) return null;

  let working = cleaned;
  // Convert trailing embedded IPv4 dotted-quad (e.g. ::ffff:192.168.1.1) into two 16-bit hex groups.
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const ipv4Part = working.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segment: string): number[] | null => {
    if (segment === '') return [];
    const tokens = segment.split(':');
    const parsed: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      parsed.push(parseInt(token, 16));
    }
    return parsed;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]);
    if (!groups || groups.length !== 8) return null;
    return groups;
  }

  const left = parseSegmentList(doubleColonParts[0]);
  const right = parseSegmentList(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function getBlockedIpv4Reason(octets: [number, number, number, number]): string | null {
  const [a, b] = octets;
  if (a === 0) {
    return 'Unspecified address (0.0.0.0/8) is blocked.';
  }
  if (a === 127) {
    return 'Loopback address (127.0.0.0/8) is blocked for remote providers.';
  }
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return 'Private RFC1918 network address is blocked.';
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return 'CGNAT address (100.64.0.0/10) is blocked.';
  }
  if (a === 169 && b === 254) {
    return 'Link-local / cloud metadata address (169.254.0.0/16) is blocked.';
  }
  if (a >= 224) {
    return 'Multicast / reserved IPv4 address is blocked.';
  }
  return null;
}

function getBlockedIpv6Reason(groups: number[]): string | null {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  if (groups.every((g) => g === 0)) {
    return 'Unspecified IPv6 address (::) is blocked.';
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
    return 'IPv6 loopback address (::1) is blocked for remote providers.';
  }

  // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-translated IPv6 (::ffff:0:0:0/96)
  if (
    (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) ||
    (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0)
  ) {
    const mappedOctets: [number, number, number, number] = [
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ];
    const mappedReason = getBlockedIpv4Reason(mappedOctets);
    if (mappedReason) {
      return `IPv4-mapped IPv6 address blocked: ${mappedReason}`;
    }
  }

  // IPv4-compatible deprecated IPv6 (::/96, excluding :: and ::1 handled above)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const compatOctets: [number, number, number, number] = [
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ];
    const compatReason = getBlockedIpv4Reason(compatOctets);
    if (compatReason) {
      return `IPv4-compatible IPv6 address blocked: ${compatReason}`;
    }
  }

  // NAT64 well-known prefix (64:ff9b::/96)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const nat64Octets: [number, number, number, number] = [
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ];
    const nat64Reason = getBlockedIpv4Reason(nat64Octets);
    if (nat64Reason) {
      return `NAT64 embedded IPv4 address blocked: ${nat64Reason}`;
    }
  }

  // Unique Local Address fc00::/7 (fc00:: - fdff::)
  if ((g0 & 0xfe00) === 0xfc00) {
    return 'IPv6 unique local address (fc00::/7) is blocked.';
  }
  // Link-Local fe80::/10 (fe80:: - febf::)
  if ((g0 & 0xffc0) === 0xfe80) {
    return 'IPv6 link-local address (fe80::/10) is blocked.';
  }
  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) {
    return 'IPv6 multicast address (ff00::/8) is blocked.';
  }

  return null;
}

function isExactIpv6Loopback(input: string): boolean {
  const groups = parseIpv6Groups(input);
  if (!groups) return false;
  return (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1
  );
}

function isStrictLoopbackIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return trimmed === '127.0.0.1' || isExactIpv6Loopback(trimmed);
}

function isPrivateLanIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isAllowedLocalLanIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip.trim());
  return octets !== null && isPrivateLanIpv4Octets(octets);
}

function isExactLocalLoopbackHost(unbracketedHost: string): boolean {
  const lower = unbracketedHost.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || isExactIpv6Loopback(lower);
}

function getBlockedIpLiteralReason(address: string): { isIp: boolean; reason: string | null } {
  const unbracketed = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const ipv4 = parseIpv4Octets(unbracketed);
  if (ipv4) {
    return { isIp: true, reason: getBlockedIpv4Reason(ipv4) };
  }
  if (unbracketed.includes(':')) {
    const ipv6 = parseIpv6Groups(unbracketed);
    if (!ipv6) {
      return { isIp: true, reason: 'Invalid IPv6 address.' };
    }
    return { isIp: true, reason: getBlockedIpv6Reason(ipv6) };
  }
  return { isIp: false, reason: null };
}

/**
 * Strict SSRF validator for LLM Provider Base URLs:
 * - Default (`isLocal` false/omitted): requires `https:` ONLY; rejects embedded credentials,
 *   query strings, fragments, loopback (`127.0.0.0/8`, `localhost`, `*.localhost`, `::1`),
 *   RFC1918 private (`10/8`, `172.16/12`, `192.168/16`), CGNAT (`100.64/10`),
 *   link-local / cloud metadata (`169.254/16`, `fe80::/10`), IPv6 ULA (`fc00::/7`),
 *   unspecified (`0.0.0.0/8`, `::`), and IPv4-mapped IPv6 (`::ffff:...`) variants.
 * - Explicit Ollama / local exemption (`isLocal: true`): allows `http:` or `https:` ONLY when
 *   the hostname is exact loopback (`127.0.0.1`, `localhost`, `::1` / `[::1]`).
 *   Still strictly blocks metadata, private RFC1918, ULA, link-local, 0.0.0.0, and non-loopback hosts.
 */
export function validateProviderBaseUrl(
  rawUrl: string,
  options: ProviderUrlValidationOptions = {},
): UrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Base URL cannot be empty.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Embedded credentials (user:pass@) are not allowed in Base URL.' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'Query parameters and fragments are not allowed in Base URL.' };
  }

  const isLocal = Boolean(options.isLocal);
  if (!isLocal) {
    if (parsed.protocol !== 'https:') {
      return {
        ok: false,
        error: `Unsupported protocol "${parsed.protocol}". Remote providers must use https:.`,
      };
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: `Unsupported protocol "${parsed.protocol}". Local providers only allow http: or https: on loopback.`,
    };
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost) {
    return { ok: false, error: 'Base URL must include a valid hostname.' };
  }

  const isBracketed = rawHost.startsWith('[') && rawHost.endsWith(']');
  const unbracketed = isBracketed ? rawHost.slice(1, -1) : rawHost;

  if (isLocal) {
    const allowLan = Boolean(options.allowInsecureLanHttp);
    const isLoopback = isExactLocalLoopbackHost(unbracketed);
    const isAllowedLan = allowLan && isAllowedLocalLanIpv4(unbracketed);
    if (!isLoopback && !isAllowedLan) {
      return {
        ok: false,
        error: allowLan
          ? 'Local providers (isLocal: true, allowInsecureLanHttp: true) are restricted to exact loopback hosts (127.0.0.1, localhost, [::1]) or RFC1918 private LAN IPv4 addresses.'
          : 'Local providers (isLocal: true) are strictly restricted to exact loopback hosts (127.0.0.1, localhost, [::1]).',
      };
    }
    return {
      ok: true,
      normalizedOriginUrl: parsed.toString().replace(/\/+$/, ''),
    };
  }

  const hostWithoutTrailingDots = unbracketed.replace(/\.+$/, '');
  if (
    hostWithoutTrailingDots === 'localhost' ||
    hostWithoutTrailingDots.endsWith('.localhost')
  ) {
    return {
      ok: false,
      error: 'Loopback host (localhost / *.localhost) is blocked for remote providers.',
    };
  }

  if (isBracketed) {
    const ipv6 = parseIpv6Groups(unbracketed);
    if (!ipv6) {
      return { ok: false, error: 'Invalid IPv6 host in Base URL.' };
    }
    const reason = getBlockedIpv6Reason(ipv6);
    if (reason) {
      return { ok: false, error: reason };
    }
    return {
      ok: true,
      normalizedOriginUrl: parsed.toString().replace(/\/+$/, ''),
    };
  }

  const ipCheck = getBlockedIpLiteralReason(unbracketed);
  if (ipCheck.isIp && ipCheck.reason) {
    return { ok: false, error: ipCheck.reason };
  }

  return {
    ok: true,
    normalizedOriginUrl: parsed.toString().replace(/\/+$/, ''),
  };
}

/**
 * Async SSRF validator with DNS resolution check (guards against DNS rebinding to
 * private, loopback, CGNAT, or cloud metadata IPs).
 *
 * Security note (TOCTOU): callers pass the URL string to global `fetch()` after this check,
 * so the OS/undici resolves DNS again. `undici` is not a direct project dependency, so
 * strict IP pinning (custom lookup/Agent retaining TLS SNI and `Host`) should be added when
 * introducing an HTTP agent dependency or migrating outbound calls to `node:https`.
 */
export async function validateProviderBaseUrlWithDns(
  rawUrl: string,
  options: ProviderUrlDnsValidationOptions = {},
): Promise<UrlValidationResult> {
  const syncResult = validateProviderBaseUrl(rawUrl, {
    isLocal: options.isLocal,
    allowInsecureLanHttp: options.allowInsecureLanHttp,
  });
  if (!syncResult.ok) {
    return syncResult;
  }

  const parsed = new URL(rawUrl.trim());
  const rawHost = parsed.hostname.toLowerCase();
  const unbracketed =
    rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;

  // Literal IP addresses were already strictly validated above.
  if (getBlockedIpLiteralReason(unbracketed).isIp) {
    return syncResult;
  }

  const lookupFn = options.dnsLookup ?? defaultDnsLookup;
  let records: DnsLookupAddress[];
  try {
    records = await lookupFn(unbracketed, { all: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `DNS resolution failed for "${unbracketed}": ${msg}`,
    };
  }

  if (!Array.isArray(records) || records.length === 0) {
    return {
      ok: false,
      error: `DNS resolution returned no IP addresses for "${unbracketed}".`,
    };
  }

  const isLocal = Boolean(options.isLocal);
  const allowLan = isLocal && Boolean(options.allowInsecureLanHttp);
  for (const record of records) {
    const addr = record?.address?.trim();
    if (!addr) {
      return {
        ok: false,
        error: `DNS resolution returned an empty address for "${unbracketed}".`,
      };
    }

    if (isLocal) {
      if (!isStrictLoopbackIp(addr) && !(allowLan && isAllowedLocalLanIpv4(addr))) {
        return {
          ok: false,
          error: `Local provider host "${unbracketed}" resolved to non-loopback IP "${addr}".`,
        };
      }
      continue;
    }

    const ipCheck = getBlockedIpLiteralReason(addr);
    if (!ipCheck.isIp) {
      return {
        ok: false,
        error: `DNS resolution returned an invalid IP address "${addr}" for "${unbracketed}".`,
      };
    }
    if (ipCheck.reason) {
      return {
        ok: false,
        error: `Resolved IP "${addr}" for "${unbracketed}" is blocked: ${ipCheck.reason}`,
      };
    }
  }

  return syncResult;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

function isPrivateLanIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isBlockedHost(hostname: string): string | null {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === '0.0.0.0' ||
    lower === '::' ||
    lower === '::ffff:0:0' ||
    lower === '::ffff:0.0.0.0'
  ) {
    return '0.0.0.0 / unspecified host is blocked.';
  }
  if (
    lower.startsWith('169.254.') ||
    lower.startsWith('::ffff:a9fe:') ||
    lower.startsWith('::ffff:169.254.')
  ) {
    return 'Link-local metadata address (169.254.0.0/16) is blocked.';
  }
  if (/^fe[89ab][0-9a-f]:/.test(lower)) {
    return 'IPv6 link-local address (fe80::/10) is blocked.';
  }
  return null;
}

/**
 * SSRF & URL safety validator (#5 P0-4):
 * - Remote: https: only.
 * - http: allowed ONLY for loopback (localhost / 127.0.0.1 / [::1]) or explicit LAN toggle (RFC1918).
 * - Blocks file:, data:, 169.254.0.0/16, fe80::/10, 0.0.0.0, embedded user:pass@, query/fragment strings.
 */
export function validateBaseUrl(
  rawUrl: string,
  options: UrlValidationOptions = {},
): UrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Base URL cannot be empty.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: `Unsupported protocol "${parsed.protocol}". Only https: (or loopback http:) is allowed.` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Embedded credentials (user:pass@) are not allowed in Base URL.' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'Query parameters and fragments are not allowed in Base URL.' };
  }

  const blockedReason = isBlockedHost(parsed.hostname);
  if (blockedReason) {
    return { ok: false, error: blockedReason };
  }

  if (parsed.protocol === 'http:') {
    const loopback = isLoopbackHost(parsed.hostname);
    const allowedLan = Boolean(options.allowInsecureLanHttp) && isPrivateLanIpv4(parsed.hostname);
    if (!loopback && !allowedLan) {
      return {
        ok: false,
        error:
          'Insecure http: is only permitted for loopback (localhost/127.0.0.1/[::1]) or private LAN IPs when allow_insecure_lan_http is enabled.',
      };
    }
  }

  return {
    ok: true,
    normalizedOriginUrl: parsed.toString().replace(/\/+$/, ''),
  };
}

/**
 * Sanitize user-facing meeting title into a safe cross-platform filename (#5 P1-6).
 */
export function sanitizeFilename(rawName: string, fallback = 'meeting-summary', maxLen = 120): string {
  const withoutSeparators = rawName
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim();

  let candidate = withoutSeparators || fallback;
  if (WINDOWS_RESERVED_NAMES.test(candidate)) {
    candidate = `_${candidate}`;
  }
  if (candidate.length > maxLen) {
    candidate = candidate.slice(0, maxLen).trim().replace(/\.+$/, '');
  }
  return candidate || fallback;
}

/**
 * Enforce `path.resolve` containment check so internal paths cannot escape rootDir.
 */
export function assertPathInside(rootDir: string, targetPath: string): string {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(resolvedRoot, targetPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path traversal rejected: "${targetPath}" escapes "${resolvedRoot}".`);
  }
  return resolvedTarget;
}

/**
 * Enforce both lexical (`path.resolve`) and real-path (`realpathSync`) containment
 * so symlinks inside `rootDir` cannot escape the directory boundary.
 * Throws if either path does not exist or resolves outside `rootDir`.
 */
export function assertRealPathInside(rootDir: string, targetPath: string): string {
  const logicalTarget = assertPathInside(rootDir, targetPath);
  const realRoot = realpathSync(resolve(rootDir));
  const realTarget = realpathSync(logicalTarget);
  return assertPathInside(realRoot, realTarget);
}
