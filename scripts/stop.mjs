#!/usr/bin/env node
import { readFileSync } from "node:fs";

const path = process.env.RUNNING_FILE?.trim() || ".running";

let content;
try {
  content = readFileSync(path, "utf8");
} catch {
  console.error(`no running marker at ${path}`);
  process.exit(1);
}

const pid = Number((content.split("\n")[0] ?? "").trim());
if (!Number.isInteger(pid) || pid <= 0) {
  console.error(`no pid in running marker at ${path}`);
  process.exit(1);
}

try {
  process.kill(pid, "SIGTERM");
  console.log(`sent SIGTERM to pid ${pid}`);
} catch (error) {
  if (error.code === "ESRCH") {
    console.error(`pid ${pid} is not running; the marker at ${path} is stale`);
    process.exit(1);
  }
  throw error;
}
