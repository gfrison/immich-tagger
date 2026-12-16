import { openSync, writeSync } from "node:fs";

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

function stamp(): string {
  return new Date().toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fileWarn(file: string, detail: string): void {
  console.log(`${stamp()} WARN  LOG_FILE ${file} ${detail}`);
}

/**
 * The whole run logs to stdout: warn and error keep their level prefix but
 * stay on stdout, so one stream holds the complete record. When `file` is
 * given (the LOG_FILE environment variable), every line is appended there
 * too; a file that cannot be opened or written is reported once on stdout
 * and logging continues stdout-only. Lines are written synchronously, so
 * nothing is buffered and the file always matches stdout.
 */
export function consoleLogger(file?: string): Logger {
  let fd: number | undefined;
  let fileBroken = false;
  if (file !== undefined && file !== "") {
    try {
      fd = openSync(file, "a");
    } catch (error) {
      fileBroken = true;
      fileWarn(file, `could not be opened (${errorMessage(error)}); logging to stdout only`);
    }
  }

  const emit = (level: string, message: string): void => {
    const line = `${stamp()} ${level} ${message}`;
    console.log(line);
    if (fd === undefined || fileBroken) {
      return;
    }
    try {
      writeSync(fd, `${line}\n`);
    } catch (error) {
      fileBroken = true;
      fileWarn(file as string, `write failed (${errorMessage(error)}); logging to stdout only`);
    }
  };

  return {
    info: (message) => emit("INFO ", message),
    warn: (message) => emit("WARN ", message),
    error: (message) => emit("ERROR", message),
  };
}

export function silentLogger(): Logger {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

export interface CollectedLogs {
  logger: Logger;
  lines: string[];
}

export function collectingLogger(): CollectedLogs {
  const lines: string[] = [];
  return {
    lines,
    logger: {
      info: (message) => lines.push(`INFO ${message}`),
      warn: (message) => lines.push(`WARN ${message}`),
      error: (message) => lines.push(`ERROR ${message}`),
    },
  };
}
