import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { redactSecrets } from '../security/keystore';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
const LOG_FILENAME = 'meetmind.log';
const ROTATED_LOG_FILENAME = 'meetmind.log.1';

function formatMeta(meta: unknown): string {
  if (meta === undefined || meta === null) return '';
  if (meta instanceof Error) {
    return ` ${meta.stack || meta.message}`;
  }
  if (typeof meta === 'string') {
    return ` ${meta}`;
  }
  try {
    return ` ${JSON.stringify(meta)}`;
  } catch {
    return ` ${String(meta)}`;
  }
}

export class DiagnosticLogger {
  private readonly logsDir: string;
  private readonly logFilePath: string;
  private readonly rotatedFilePath: string;

  constructor(logsDir: string) {
    this.logsDir = logsDir;
    this.logFilePath = join(logsDir, LOG_FILENAME);
    this.rotatedFilePath = join(logsDir, ROTATED_LOG_FILENAME);
    try {
      mkdirSync(logsDir, { recursive: true });
    } catch {
      // Best-effort directory creation; writes will gracefully fail if unwritable.
    }
  }

  getLogsDir(): string {
    return this.logsDir;
  }

  getLogFilePath(): string {
    return this.logFilePath;
  }

  write(level: LogLevel, scope: string, message: string, meta?: unknown): void {
    const rawLine = `[${new Date().toISOString()}] [${level}] [${scope}] ${message}${formatMeta(meta)}`;
    const safeLine = redactSecrets(rawLine);

    try {
      if (!existsSync(this.logsDir)) {
        mkdirSync(this.logsDir, { recursive: true });
      }
      if (existsSync(this.logFilePath)) {
        const size = statSync(this.logFilePath).size;
        if (size >= MAX_LOG_FILE_BYTES) {
          try {
            renameSync(this.logFilePath, this.rotatedFilePath);
          } catch {
            // ignore rotation failure
          }
        }
      }
      appendFileSync(this.logFilePath, `${safeLine}\n`, 'utf8');
    } catch {
      // Never crash app due to logging I/O failures.
    }
  }

  info(scope: string, message: string, meta?: unknown): void {
    this.write('INFO', scope, message, meta);
  }

  warn(scope: string, message: string, meta?: unknown): void {
    this.write('WARN', scope, message, meta);
  }

  error(scope: string, message: string, meta?: unknown): void {
    this.write('ERROR', scope, message, meta);
  }

  /** Creates a `console`-compatible adapter scoped to a subsystem for `PermissionLogger` etc. */
  asConsoleLike(scope = 'App'): Pick<Console, 'info' | 'warn' | 'error'> {
    return {
      info: (msg?: unknown, ...rest: unknown[]) => {
        const text = typeof msg === 'string' ? msg : String(msg ?? '');
        const meta = rest.length === 0 ? undefined : rest.length === 1 ? rest[0] : rest;
        console.info(text, ...rest);
        this.info(scope, text, meta);
      },
      warn: (msg?: unknown, ...rest: unknown[]) => {
        const text = typeof msg === 'string' ? msg : String(msg ?? '');
        const meta = rest.length === 0 ? undefined : rest.length === 1 ? rest[0] : rest;
        console.warn(text, ...rest);
        this.warn(scope, text, meta);
      },
      error: (msg?: unknown, ...rest: unknown[]) => {
        const text = typeof msg === 'string' ? msg : String(msg ?? '');
        const meta = rest.length === 0 ? undefined : rest.length === 1 ? rest[0] : rest;
        console.error(text, ...rest);
        this.error(scope, text, meta);
      },
    };
  }

  readRecentLines(maxLines = 200): string {
    const safeLimit = Math.max(10, Math.min(2000, Math.round(maxLines)));
    const chunkSize = 64 * 1024;
    const maxScanBytes = 2 * 1024 * 1024;
    let fd: number | null = null;
    try {
      if (!existsSync(this.logFilePath)) {
        return '';
      }
      fd = openSync(this.logFilePath, 'r');
      const fileSize = fstatSync(fd).size;
      if (fileSize <= 0) {
        return '';
      }

      const chunks: Buffer[] = [];
      let position = fileSize;
      let bytesScanned = 0;
      let newlineCount = 0;

      while (position > 0 && bytesScanned < maxScanBytes && newlineCount <= safeLimit) {
        const toRead = Math.min(chunkSize, position, maxScanBytes - bytesScanned);
        position -= toRead;
        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = readSync(fd, buf, 0, toRead, position);
        if (bytesRead <= 0) break;
        const slice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
        chunks.unshift(slice);
        bytesScanned += bytesRead;
        for (let i = 0; i < slice.length; i += 1) {
          if (slice[i] === 0x0a) newlineCount += 1;
        }
      }

      const content = Buffer.concat(chunks).toString('utf8');
      const lines = content.split(/\r?\n/);
      // Drop potentially truncated leading partial line if we stopped mid-file.
      if (position > 0 && lines.length > 0) {
        lines.shift();
      }
      // Trim trailing empty line from final newline.
      if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
      }
      return redactSecrets(lines.slice(-safeLimit).join('\n'));
    } catch {
      return '';
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }
  }
}

let singletonLogger: DiagnosticLogger | null = null;

export function initDiagnosticLogger(logsDir: string): DiagnosticLogger {
  singletonLogger = new DiagnosticLogger(logsDir);
  return singletonLogger;
}

export function getDiagnosticLogger(): DiagnosticLogger | null {
  return singletonLogger;
}

export function logInfo(scope: string, message: string, meta?: unknown): void {
  if (singletonLogger) {
    singletonLogger.info(scope, message, meta);
  }
}

export function logWarn(scope: string, message: string, meta?: unknown): void {
  if (singletonLogger) {
    singletonLogger.warn(scope, message, meta);
  }
}

export function logError(scope: string, message: string, meta?: unknown): void {
  if (singletonLogger) {
    singletonLogger.error(scope, message, meta);
  }
}
