import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  assertPathInside,
  assertRealPathInside,
  maskSecretValue,
  redactSecrets,
  sanitizeCustomHeaders,
  sanitizeFilename,
  SecretVault,
  validateProviderBaseUrl,
  validateProviderBaseUrlWithDns,
} from '../src/main/security/keystore';

function makeMockBackend(overrides?: {
  available?: boolean;
  backend?: string;
  throwOnDecrypt?: boolean;
}) {
  return {
    isEncryptionAvailable: () => overrides?.available ?? true,
    getSelectedStorageBackend: () => overrides?.backend ?? 'keychain',
    encryptString: (text: string) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      if (overrides?.throwOnDecrypt) throw new Error('CDHash mismatch');
      const s = buf.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('Corrupt blob');
      return s.slice(4);
    },
  };
}

describe('SecretVault & security utilities', () => {
  it('fails closed when encryption is unavailable or Linux basic_text backend is active', () => {
    const unavailableVault = new SecretVault(makeMockBackend({ available: false }));
    const res1 = unavailableVault.storeApiKey('p1', 'demo-key-1234');
    expect(res1.encryptedBlob).toBeNull();
    expect(res1.status).toBe('memory_only');
    expect(res1.warning).toBeTruthy();
    expect(unavailableVault.readApiKey('p1', null)).toEqual({
      ok: true,
      value: 'demo-key-1234',
      status: 'memory_only',
    });

    const basicTextVault = new SecretVault(makeMockBackend({ backend: 'basic_text' }));
    const res2 = basicTextVault.storeApiKey('p2', 'demo-key-5678');
    expect(res2.encryptedBlob).toBeNull();
    expect(res2.status).toBe('memory_only');
    expect(basicTextVault.getStatus().warning).toContain('basic_text');
  });

  it('encrypts API keys and custom headers and marks decrypt errors as key_unreadable', () => {
    const vault = new SecretVault(makeMockBackend());
    const stored = vault.storeApiKey('p1', 'tok-demo-a3f9');
    expect(stored.status).toBe('configured');
    expect(stored.encryptedBlob).not.toBeNull();
    expect(stored.maskedValue).toBe(maskSecretValue('tok-demo-a3f9'));

    const headersStored = vault.storeCustomHeaders('p1', {
      Host: 'evil.example',
      'Content-Length': '999',
      'X-Custom-Auth': 'hdr-demo-9876',
      'X-Title': 'MeetMind',
    });
    expect(headersStored.encryptedBlob).not.toBeNull();
    expect(headersStored.meta.map((m) => m.key)).toEqual(['X-Custom-Auth', 'X-Title']);
    expect(headersStored.meta[0].isSecret).toBe(true);
    expect(headersStored.meta[1].maskedValue).toBe('MeetMind');

    const brokenVault = new SecretVault(makeMockBackend({ throwOnDecrypt: true }));
    expect(brokenVault.readApiKey('p1', stored.encryptedBlob)).toEqual({
      ok: false,
      status: 'key_unreadable',
    });
    expect(sanitizeCustomHeaders({ 'Transfer-Encoding': 'chunked', 'X-Ok': '1' })).toEqual({
      'X-Ok': '1',
    });
  });

  it('redacts Bearer, API key headers (including JSON-quoted), proxy-authorization, cookies, apiKey, and token prefixes from logs', () => {
    const raw =
      'Failed Authorization: Bearer abc123.def456 {"x-api-key":"myval","x-goog-api-key":"gval","apiKey":"kval123"} ' +
      'Proxy-Authorization: Basic cHJveHlzZWNyZXQ= ' +
      'Cookie: session=sesssecret99; theme=dark\n' +
      'Set-Cookie: sid=setcookiesecret; HttpOnly\n' +
      'keys=sk-proj1234567890abcd and AIzaSyDemoKeyValue12345 ' +
      'https://host?key=qsecret&api_key=qapikey&access_token=qtoken&x=1';
    const clean = redactSecrets(raw);
    for (const secret of [
      'abc123.def456',
      'myval',
      'gval',
      'kval123',
      'cHJveHlzZWNyZXQ=',
      'sesssecret99',
      'setcookiesecret',
      'sk-proj1234567890abcd',
      'AIzaSyDemoKeyValue12345',
      'qsecret',
      'qapikey',
      'qtoken',
    ]) {
      expect(clean).not.toContain(secret);
    }
    expect(clean).toContain('[REDACTED]');
  });

  it('allows query parameters only when allowQuery: true while still rejecting fragments and private targets', async () => {
    const signedUrl = new URL('/assets/model.onnx?X-Amz-Signature=abc123&expires=999', 'https://' + 'cdn.release.test').toString();
    const fragUrl = new URL('/assets/model.onnx?sig=1#frag', 'https://' + 'cdn.release.test').toString();

    expect(validateProviderBaseUrl(signedUrl).ok).toBe(false);
    expect(validateProviderBaseUrl(signedUrl, { allowQuery: true }).ok).toBe(true);
    expect(validateProviderBaseUrl(fragUrl, { allowQuery: true }).ok).toBe(false);

    const dnsOk = await validateProviderBaseUrlWithDns(signedUrl, {
      allowQuery: true,
      dnsLookup: async () => [{ address: '1.1.1.1', family: 4 }],
    });
    expect(dnsOk.ok).toBe(true);

    const dnsBlocked = await validateProviderBaseUrlWithDns(signedUrl, {
      allowQuery: true,
      dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
    });
    expect(dnsBlocked.ok).toBe(false);
  });

  it('enforces realpath symlink containment in assertRealPathInside', () => {
    const base = mkdtempSync(join(tmpdir(), 'meetmind-realpath-'));
    const outside = mkdtempSync(join(tmpdir(), 'meetmind-outside-'));
    try {
      const insideDir = join(base, 'm1');
      mkdirSync(insideDir, { recursive: true });
      const insideFile = join(insideDir, 'sys.wav');
      writeFileSync(insideFile, 'ok');
      expect(assertRealPathInside(base, insideFile)).toContain('sys.wav');

      const secretFile = join(outside, 'secret.txt');
      writeFileSync(secretFile, 'top-secret');
      const escapeLink = join(insideDir, 'escape-dir');
      symlinkSync(outside, escapeLink);
      expect(() => assertRealPathInside(base, join(escapeLink, 'secret.txt'))).toThrow(
        /Path traversal rejected/,
      );
      expect(() => assertRealPathInside(base, join(escapeLink, 'new-file.wav'))).toThrow(
        /Path traversal rejected/,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('sanitizes filenames (including Windows reserved names) and enforces directory containment', () => {
    expect(sanitizeFilename('CON')).toBe('_CON');
    expect(sanitizeFilename('..产品/评审:Q4*?.')).toBe('产品 评审 Q4');
    expect(sanitizeFilename('a'.repeat(200)).length).toBe(120);

    expect(assertPathInside('/tmp/root', 'm1/video.mp4')).toBe('/tmp/root/m1/video.mp4');
    expect(() => assertPathInside('/tmp/root', '../escape.mp4')).toThrow(/Path traversal rejected/);
  });

  describe('validateProviderBaseUrl & validateProviderBaseUrlWithDns (strict SSRF + Ollama exemption)', () => {
    it('enforces https-only and blocks all loopback, private, CGNAT, metadata, ULA, unspecified, and IPv4-mapped IPv6 hosts by default', () => {
      // Valid remote HTTPS endpoints
      expect(validateProviderBaseUrl('https://open.bigmodel.cn/api/paas/v4').ok).toBe(true);
      expect(validateProviderBaseUrl('https://api.openai.com/v1').ok).toBe(true);
      expect(validateProviderBaseUrl('https://api.anthropic.com').ok).toBe(true);
      expect(validateProviderBaseUrl('https://93.184.216.34/v1').ok).toBe(true);
      expect(validateProviderBaseUrl('https://172.15.0.1/v1').ok).toBe(true);
      expect(validateProviderBaseUrl('https://172.32.0.1/v1').ok).toBe(true);
      expect(validateProviderBaseUrl('https://100.63.0.1/v1').ok).toBe(true);
      expect(validateProviderBaseUrl('https://100.128.0.1/v1').ok).toBe(true);

      // Blocked schemes / credentials / query / fragment
      const rejectedByDefault = [
        '',
        'not-a-url',
        'http://api.openai.com/v1',
        'http://127.0.0.1:11434/v1',
        'http://localhost:11434/v1',
        'http://[::1]:11434/v1',
        'file:///etc/passwd',
        'data:text/plain;base64,abc',
        'ftp://api.example.com/v1',
        'https://user:pass@api.openai.com/v1',
        'https://user@api.openai.com/v1',
        'https://api.openai.com/v1?key=abc',
        'https://api.openai.com/v1#frag',
        // Loopback even over https when isLocal is false
        'https://127.0.0.1/v1',
        'https://127.0.0.2/v1',
        'https://127.255.255.254/v1',
        'https://localhost/v1',
        'https://localhost./v1',
        'https://api.localhost/v1',
        'https://[::1]/v1',
        'https://[0:0:0:0:0:0:0:1]/v1',
        // RFC1918 private
        'https://10.0.0.1/v1',
        'https://10.255.255.254/v1',
        'https://172.16.0.1/v1',
        'https://172.31.255.254/v1',
        'https://192.168.0.1/v1',
        'https://192.168.1.100/v1',
        // CGNAT
        'https://100.64.0.1/v1',
        'https://100.127.255.254/v1',
        // Link-local & cloud metadata
        'https://169.254.169.254/latest/meta-data',
        'https://169.254.0.1/v1',
        'https://[fe80::1]/v1',
        'https://[fe91::1]/v1',
        'https://[febf::1]/v1',
        // IPv6 ULA (fc00::/7)
        'https://[fc00::1]/v1',
        'https://[fd12:3456:789a::1]/v1',
        // Unspecified
        'https://0.0.0.0/v1',
        'https://0.1.2.3/v1',
        'https://[::]/v1',
        // IPv4-mapped IPv6 (dotted & hex)
        'https://[::ffff:127.0.0.1]/v1',
        'https://[::ffff:7f00:1]/v1',
        'https://[::ffff:169.254.169.254]/v1',
        'https://[::ffff:a9fe:a9fe]/v1',
        'https://[::ffff:192.168.1.1]/v1',
        'https://[::ffff:c0a8:101]/v1',
        'https://[::ffff:10.0.0.1]/v1',
        'https://[::ffff:a00:1]/v1',
        'https://[::ffff:100.64.0.1]/v1',
        'https://[::ffff:0.0.0.0]/v1',
        'https://[::ffff:0:0]/v1',
      ];

      for (const url of rejectedByDefault) {
        expect(validateProviderBaseUrl(url).ok, `expected "${url}" to be rejected`).toBe(false);
      }
    });

    it('exempts ONLY exact loopback hosts when isLocal: true while still blocking metadata/private/non-loopback', () => {
      expect(validateProviderBaseUrl('http://127.0.0.1:11434/v1', { isLocal: true }).ok).toBe(true);
      expect(validateProviderBaseUrl('https://127.0.0.1:11434/v1', { isLocal: true }).ok).toBe(true);
      expect(validateProviderBaseUrl('http://localhost:11434/v1', { isLocal: true }).ok).toBe(true);
      expect(validateProviderBaseUrl('http://[::1]:11434/v1', { isLocal: true }).ok).toBe(true);

      const rejectedEvenWhenLocal = [
        'http://169.254.169.254/latest/meta-data',
        'https://169.254.169.254/latest/meta-data',
        'http://169.254.0.1/v1',
        'http://10.0.0.1:11434/v1',
        'http://172.16.0.1:11434/v1',
        'http://192.168.1.1:11434/v1',
        'http://[fc00::1]:11434/v1',
        'http://[fe80::1]:11434/v1',
        'http://0.0.0.0:11434/v1',
        'http://[::]:11434/v1',
        'http://127.0.0.2:11434/v1',
        'http://sub.localhost:11434/v1',
        'http://api.openai.com/v1',
        'https://api.openai.com/v1',
        'file:///etc/passwd',
        'http://user:pass@127.0.0.1:11434/v1',
        'http://127.0.0.1:11434/v1?x=1',
        'http://127.0.0.1:11434/v1#frag',
      ];

      for (const url of rejectedEvenWhenLocal) {
        expect(
          validateProviderBaseUrl(url, { isLocal: true }).ok,
          `expected "${url}" with isLocal=true to be rejected`,
        ).toBe(false);
      }
    });

    it('blocks DNS rebinding to loopback, private, CGNAT, metadata, ULA, and IPv4-mapped IPv6 addresses', async () => {
      const publicLookup = vi.fn(async () => [
        { address: '104.18.7.192', family: 4 },
        { address: '2606:4700::6812:7c0', family: 6 },
      ]);
      const okRes = await validateProviderBaseUrlWithDns('https://api.example.com/v1', {
        dnsLookup: publicLookup,
      });
      expect(okRes.ok).toBe(true);
      expect(publicLookup).toHaveBeenCalledWith('api.example.com', { all: true });

      const dangerousIps = [
        '127.0.0.1',
        '10.0.0.5',
        '172.16.10.1',
        '192.168.1.10',
        '100.64.0.2',
        '169.254.169.254',
        '0.0.0.0',
        '::1',
        '::',
        'fc00::1',
        'fd00::1234',
        'fe80::1',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
        '::ffff:169.254.169.254',
        '::ffff:a9fe:a9fe',
        '::ffff:c0a8:101',
      ];

      for (const ip of dangerousIps) {
        const res = await validateProviderBaseUrlWithDns('https://rebind.example.com/v1', {
          dnsLookup: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: ip },
          ],
        });
        expect(res.ok, `expected DNS IP "${ip}" to be blocked`).toBe(false);
      }

      // DNS failure fails closed
      const errRes = await validateProviderBaseUrlWithDns('https://missing.example.com/v1', {
        dnsLookup: async () => {
          throw new Error('ENOTFOUND');
        },
      });
      expect(errRes.ok).toBe(false);
      expect(errRes.error).toContain('DNS resolution failed');
    });

    it('verifies DNS resolves strictly to loopback when isLocal: true and host is localhost', async () => {
      const okLocal = await validateProviderBaseUrlWithDns('http://localhost:11434/v1', {
        isLocal: true,
        dnsLookup: async () => [
          { address: '127.0.0.1', family: 4 },
          { address: '::1', family: 6 },
        ],
      });
      expect(okLocal.ok).toBe(true);

      const poisonedLocal = await validateProviderBaseUrlWithDns('http://localhost:11434/v1', {
        isLocal: true,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      });
      expect(poisonedLocal.ok).toBe(false);
      expect(poisonedLocal.error).toContain('non-loopback');

      // Literal loopback skips DNS lookup completely
      const dnsSpy = vi.fn(async () => [{ address: '169.254.169.254', family: 4 }]);
      const literalOk = await validateProviderBaseUrlWithDns('http://127.0.0.1:11434/v1', {
        isLocal: true,
        dnsLookup: dnsSpy,
      });
      expect(literalOk.ok).toBe(true);
      expect(dnsSpy).not.toHaveBeenCalled();
    });

    it('allows RFC1918 LAN IPv4 ONLY when both isLocal: true and allowInsecureLanHttp: true', async () => {
      // Still blocked when only allowInsecureLanHttp is set without isLocal
      expect(
        validateProviderBaseUrl('http://192.168.1.20:11434/v1', {
          isLocal: false,
          allowInsecureLanHttp: true,
        }).ok,
      ).toBe(false);

      // Still blocked when only isLocal is set without allowInsecureLanHttp
      expect(
        validateProviderBaseUrl('http://192.168.1.20:11434/v1', {
          isLocal: true,
          allowInsecureLanHttp: false,
        }).ok,
      ).toBe(false);

      // Allowed RFC1918 LAN IPv4 when both are explicitly enabled
      expect(
        validateProviderBaseUrl('http://192.168.1.20:11434/v1', {
          isLocal: true,
          allowInsecureLanHttp: true,
        }).ok,
      ).toBe(true);
      expect(
        validateProviderBaseUrl('http://10.0.5.8:1234/v1', {
          isLocal: true,
          allowInsecureLanHttp: true,
        }).ok,
      ).toBe(true);

      // Metadata, CGNAT, link-local, unspecified, public hosts stay blocked even with both flags
      for (const bad of [
        'http://169.254.169.254/latest/meta-data',
        'http://100.64.0.1:11434/v1',
        'http://0.0.0.0:11434/v1',
        'http://[fe80::1]:11434/v1',
        'http://[fc00::1]:11434/v1',
        'http://api.openai.com/v1',
      ]) {
        expect(
          validateProviderBaseUrl(bad, { isLocal: true, allowInsecureLanHttp: true }).ok,
          `expected "${bad}" to stay blocked`,
        ).toBe(false);
      }

      // DNS resolution honors allowInsecureLanHttp only for RFC1918
      const lanDnsOk = await validateProviderBaseUrlWithDns('http://localhost:11434/v1', {
        isLocal: true,
        allowInsecureLanHttp: true,
        dnsLookup: async () => [{ address: '192.168.1.25', family: 4 }],
      });
      expect(lanDnsOk.ok).toBe(true);

      const lanDnsBad = await validateProviderBaseUrlWithDns('http://localhost:11434/v1', {
        isLocal: true,
        allowInsecureLanHttp: true,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      });
      expect(lanDnsBad.ok).toBe(false);
    });
  });
});
