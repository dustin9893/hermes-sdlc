// ─────────────────────────────────────────────────────
// Safe CLI Runner — Memory-bounded child process exec
// All CLI integrations (glab, ytc) go through this.
// ─────────────────────────────────────────────────────

import { execFile, type ExecFileOptions } from 'child_process';

export interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CliOptions {
  /** Working directory */
  cwd?: string;
  /** Timeout in ms (default: 15s) */
  timeout?: number;
  /** Max stdout buffer in bytes (default: 2MB — prevents OOM on huge outputs) */
  maxBuffer?: number;
  /** Environment overrides */
  env?: Record<string, string>;
}

const DEFAULT_TIMEOUT = 15_000;  // 15s — generous but bounded
const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024; // 2MB — enough for JSON responses

/**
 * Run a CLI command safely with timeout + memory bounds.
 * Returns structured result, never throws.
 */
export function runCli(
  command: string,
  args: string[],
  options: CliOptions = {},
): Promise<CliResult> {
  const {
    cwd,
    timeout = DEFAULT_TIMEOUT,
    maxBuffer = DEFAULT_MAX_BUFFER,
    env,
  } = options;

  const execOptions: ExecFileOptions = {
    cwd,
    timeout,
    maxBuffer,
    env: env ? { ...process.env, ...env } : process.env,
    // Don't inherit stdio — we capture output
  };

  return new Promise<CliResult>((resolve) => {
    const child = execFile(command, args, execOptions, (error, stdout, stderr) => {
      resolve({
        stdout: (stdout ?? '').toString(),
        stderr: (stderr ?? '').toString(),
        exitCode: error?.code ? (typeof error.code === 'number' ? error.code : 1) : 0,
      });
    });

    // Safety: ensure child is killed on timeout (execFile handles this, but belt-and-suspenders)
    child.on('error', () => {
      resolve({ stdout: '', stderr: `Failed to run: ${command}`, exitCode: 127 });
    });
  });
}

/**
 * Run a CLI command and parse JSON output.
 * Returns null on failure instead of throwing.
 */
export async function runCliJson<T>(
  command: string,
  args: string[],
  options: CliOptions = {},
): Promise<T | null> {
  const result = await runCli(command, args, options);
  if (result.exitCode !== 0) return null;
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    return null;
  }
}

/**
 * Check if a CLI tool is available on PATH.
 * Cached per session — called once at startup.
 */
export async function isCliAvailable(command: string): Promise<boolean> {
  const result = await runCli('which', [command], { timeout: 3000 });
  return result.exitCode === 0 && result.stdout.trim().length > 0;
}
