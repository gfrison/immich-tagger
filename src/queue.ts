import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface QueueEntry {
  id: string;
  attempts: number;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Asset ids are used as file names, so reject anything that could escape the directory. */
export function isSafeQueueId(name: string): boolean {
  return SAFE_ID.test(name) && name !== "." && name !== "..";
}

export function parseAttempts(content: string): number {
  const match = content.match(/(?:^|\n)\s*attempts=(\d+)\s*(?:\n|$)/);
  if (!match?.[1]) {
    return 0;
  }
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export async function ensureQueueDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

export async function readQueue(dir: string): Promise<QueueEntry[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const entries: QueueEntry[] = [];
  for (const name of names.sort()) {
    if (!isSafeQueueId(name)) {
      continue;
    }
    try {
      const content = await readFile(join(dir, name), "utf8");
      entries.push({ id: name, attempts: parseAttempts(content) });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EISDIR") {
        throw error;
      }
    }
  }
  return entries;
}

/** Creates the entry only when missing. Never resets an existing attempt count. */
export async function enqueue(dir: string, id: string): Promise<boolean> {
  if (!isSafeQueueId(id)) {
    throw new Error(`refusing to queue unsafe asset id: "${id}"`);
  }
  try {
    await writeFile(join(dir, id), "", { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

export async function removeFromQueue(dir: string, id: string): Promise<void> {
  try {
    await unlink(join(dir, id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

export async function writeAttempts(dir: string, id: string, attempts: number): Promise<void> {
  await writeFile(join(dir, id), `attempts=${attempts}\n`);
}

/**
 * The work list the runner drains. Normally backed by the `.pending` directory;
 * a dry run uses the in-memory variant so it cannot create, delete or age a
 * single queue file.
 */
export interface WorkQueue {
  ensure(): Promise<void>;
  read(): Promise<QueueEntry[]>;
  enqueue(id: string): Promise<boolean>;
  remove(id: string): Promise<void>;
  setAttempts(id: string, attempts: number): Promise<void>;
}

export function fileQueue(dir: string): WorkQueue {
  return {
    ensure: () => ensureQueueDir(dir),
    read: () => readQueue(dir),
    enqueue: (id) => enqueue(dir, id),
    remove: (id) => removeFromQueue(dir, id),
    setAttempts: (id, attempts) => writeAttempts(dir, id, attempts),
  };
}

/** A throwaway queue that exists only for the lifetime of the run. */
export function memoryQueue(): WorkQueue {
  const entries = new Map<string, number>();
  return {
    async ensure() {},
    async read() {
      return [...entries.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([id, attempts]) => ({ id, attempts }));
    },
    async enqueue(id) {
      if (entries.has(id)) {
        return false;
      }
      entries.set(id, 0);
      return true;
    },
    async remove(id) {
      entries.delete(id);
    },
    async setAttempts(id, attempts) {
      entries.set(id, attempts);
    },
  };
}
