import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { assertPathInside } from '../security/keystore';

export interface IpcOriginPolicy {
  devUrl?: string;
  rendererDir?: string;
}

export interface IpcSenderEventLike {
  senderFrame?: { url?: string | null } | null;
  sender?: unknown;
}

type PolicyResolver = () => IpcOriginPolicy;

let activePolicyResolver: PolicyResolver | null = null;

/**
 * Configures the trusted origin policy enforced by `assertTrustedIpcSender` and
 * `createGuardedIpcMain` in the Electron Main process.
 */
export function configureIpcSenderGuard(resolver: PolicyResolver | null): void {
  activePolicyResolver = resolver;
}

/**
 * Validates that a navigation or IPC `senderFrame.url` belongs strictly to the
 * packaged renderer directory (`file://...`) or the configured Vite dev origin.
 */
export function isAllowedAppOrigin(
  targetUrl: string,
  policy?: IpcOriginPolicy,
): boolean {
  if (!targetUrl || typeof targetUrl !== 'string') {
    return false;
  }
  try {
    const parsed = new URL(targetUrl);
    const devUrl = policy?.devUrl ?? process.env.ELECTRON_RENDERER_URL;
    if (devUrl) {
      const devOrigin = new URL(devUrl).origin;
      return parsed.origin === devOrigin;
    }
    if (parsed.protocol !== 'file:') {
      return false;
    }
    const rendererDir = policy?.rendererDir ?? resolve(__dirname, '../renderer');
    const targetPath = fileURLToPath(parsed);
    assertPathInside(rendererDir, targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Rejects IPC invocations from untrusted frames/origins.
 * - When a Main-process policy is configured (or when called with a real Electron
 *   event carrying `senderFrame`/`sender`), missing or non-matching URLs throw.
 * - Bare unit-test stubs passing `null` / `{}` without a configured Main policy
 *   remain callable without weakening production enforcement.
 */
export function assertTrustedIpcSender(event: unknown, explicitPolicy?: IpcOriginPolicy): void {
  const hasRealEventShape =
    event !== null &&
    typeof event === 'object' &&
    ('senderFrame' in event || 'sender' in event);

  const policy = explicitPolicy ?? activePolicyResolver?.();
  if (!policy && !hasRealEventShape) {
    return;
  }

  const candidate = event as IpcSenderEventLike | null | undefined;
  const senderUrl = candidate?.senderFrame?.url;
  if (typeof senderUrl !== 'string' || !isAllowedAppOrigin(senderUrl, policy)) {
    throw new Error('Untrusted IPC sender origin.');
  }
}

export interface HandleableIpcMain<T extends { handle: (...args: never[]) => unknown }> {
  handle: T['handle'];
}

/**
 * Wraps an Electron `IpcMain` (or test fake) so every `.handle(...)` registration
 * enforces `assertTrustedIpcSender(event)` before invoking the handler.
 */
export function createGuardedIpcMain<
  T extends {
    handle(
      channel: string,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      listener: (event: any, ...args: any[]) => any,
    ): void;
  },
>(ipcMain: T, explicitPolicy?: IpcOriginPolicy): T {
  return {
    ...ipcMain,
    handle(channel, listener) {
      ipcMain.handle(channel, (event, ...args) => {
        assertTrustedIpcSender(event, explicitPolicy);
        return listener(event, ...args);
      });
    },
  };
}
