export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

function stamp(): string {
  return new Date().toISOString();
}

export function consoleLogger(): Logger {
  // The whole run logs to stdout only: warn and error keep their level
  // prefix but stay on stdout, so one stream holds the complete record.
  return {
    info: (message) => console.log(`${stamp()} INFO  ${message}`),
    warn: (message) => console.log(`${stamp()} WARN  ${message}`),
    error: (message) => console.log(`${stamp()} ERROR ${message}`),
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
