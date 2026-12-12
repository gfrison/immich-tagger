import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface RunningMarker {
  path: string;
  remove(): void;
}

export interface AcquireOptions {
  pid?: number;
  now?: () => Date;
  /** Called when a marker left behind by a dead process is taken over. */
  warn?: (message: string) => void;
}

export interface RunningMarkerInfo {
  pid: number | undefined;
  startedAt: string | undefined;
}

function parseMarker(content: string): RunningMarkerInfo {
  const [pidLine = "", startedAt] = content.split("\n");
  const pid = Number(pidLine.trim());
  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : undefined,
    startedAt: startedAt?.trim() || undefined,
  };
}

/** Reads pid and timestamp from an existing marker, if it is readable. */
export function readRunningMarker(path: string): RunningMarkerInfo | undefined {
  try {
    return parseMarker(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Probes the pid: EPERM still means the process exists, just owned by someone else. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Creates the marker file exclusively. Returns null when another live run holds
 * it, which means the caller should quit immediately. A marker left behind by a
 * crashed or killed run (its pid is gone) is taken over instead of blocking forever.
 */
export function acquireRunningMarker(path: string, options: AcquireOptions = {}): RunningMarker | null {
  if (existsSync(path)) {
    const info = readRunningMarker(path);
    if (info?.pid !== undefined && isProcessAlive(info.pid)) {
      return null;
    }
    options.warn?.(
      info?.pid === undefined
        ? `removing unreadable running marker at ${path}`
        : `removing stale running marker at ${path} (pid ${info.pid} is no longer running)`,
    );
    rmSync(path, { force: true });
  }
  const directory = dirname(path);
  if (directory && directory !== ".") {
    mkdirSync(directory, { recursive: true });
  }
  const pid = options.pid ?? process.pid;
  const now = options.now ?? (() => new Date());
  try {
    writeFileSync(path, `${pid}\n${now().toISOString()}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return null;
    }
    throw error;
  }

  let removed = false;
  return {
    path,
    remove() {
      if (removed) {
        return;
      }
      removed = true;
      rmSync(path, { force: true });
    },
  };
}
