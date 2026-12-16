import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { delay, startServer } from "./helpers.js";

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await delay(20);
  }
}

function waitExit(child: ReturnType<typeof spawn>): Promise<[number | null, NodeJS.Signals | null]> {
  return new Promise((resolve) => {
    child.once("exit", (exitCode, exitSig) => resolve([exitCode, exitSig]));
  });
}

interface Spawned {
  child: ReturnType<typeof spawn>;
  output(): string;
  errors(): string;
}

// The only required environment variable is the Immich API token; the Immich
// URL is a config.yaml property (overridable with IMMICH_URL). Everything else
// must come from config.yaml in the working directory. Extra arguments are
// appended to the command line, extraEnv merges into the environment.
function spawnTagger(
  dir: string,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
): Spawned {
  const child = spawn(process.execPath, [join(process.cwd(), "dist", "src", "index.js"), ...args], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      IMMICH_URL: "http://127.0.0.1:1",
      HIMMICH_API_TOKEN: "token",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let errs = "";
  child.stdout.on("data", (chunk) => {
    out += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    errs += String(chunk);
  });
  return { child, output: () => out, errors: () => errs };
}

// Every signal the runner installs a handler for must remove the marker and exit
// with the conventional code, otherwise a stopped run blocks the next one.
for (const [signal, expectedCode] of [
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
] as const) {
  test(`creates .running at startup and removes it on ${signal}`, { timeout: 15000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));
    const runningFile = join(dir, ".running");
    const hangingLlm = await startServer(() => {
      // Intentionally never respond, so the child stays alive.
    });
    await writeFile(
      join(dir, "config.yaml"),
      `llm_base_url: ${hangingLlm.url}\nrunning_file: ${runningFile}\n`,
    );

    const { child, output, errors } = spawnTagger(dir);

    try {
      await waitFor(() => existsSync(runningFile), 5000);
      child.kill(signal);
      const [code, exitSignal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
        child.once("exit", (exitCode, exitSig) => resolve([exitCode, exitSig]));
      });
      assert.equal(code, expectedCode, `output: ${output()}`);
      assert.equal(exitSignal, null);
      assert.equal(existsSync(runningFile), false, `marker should be removed; output: ${output()}`);
      // The log is stdout only, including warnings and errors.
      assert.equal(errors(), "", `stderr must stay empty, got: ${errors()}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await hangingLlm.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("exits with an error and keeps stdout-only logging when config.yaml is missing", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));
  const runningFile = join(dir, ".running");
  await writeFile(join(dir, "unused.txt"), "");

  // No config.yaml: fatal, exit 1, and nothing is written anywhere.
  const child = spawn(process.execPath, [join(process.cwd(), "dist", "src", "index.js")], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      IMMICH_URL: "http://127.0.0.1:1",
      HIMMICH_API_TOKEN: "token",
      RUNNING_FILE: runningFile,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let errs = "";
  child.stdout.on("data", (chunk) => {
    out += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    errs += String(chunk);
  });

  try {
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once("exit", (exitCode, exitSig) => resolve([exitCode, exitSig]));
    });
    assert.equal(code, 1);
    assert.match(out, /config file not found/);
    assert.equal(errs, "", "logs must stay on stdout");
    assert.equal(existsSync(runningFile), false, "no marker may be created before the config loads");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("reports the configured version and frame count from config.yaml", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));
  const runningFile = join(dir, ".running");
  await writeFile(
    join(dir, "config.yaml"),
    ["tagger_version: 7", "frames: []", `running_file: ${runningFile}`, ""].join("\n"),
  );

  const { child, output } = spawnTagger(dir);

  try {
    await waitFor(() => output().includes("frame(s)"), 5000);
    assert.match(output(), /loaded config\.yaml: 0 frame\(s\); processing version 7/);
    assert.ok(!output().includes("undefined"), `the startup log must not print undefined: ${output()}`);
  } finally {
    child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});

test("defaults to processing version 1 when the config sets no tagger_version", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));
  const runningFile = join(dir, ".running");
  await writeFile(join(dir, "config.yaml"), `running_file: ${runningFile}\n`);

  const { child, output } = spawnTagger(dir);

  try {
    await waitFor(() => output().includes("frame(s)"), 5000);
    assert.match(output(), /loaded config\.yaml: 0 frame\(s\); processing version 1\b/);
  } finally {
    child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});

test("loads frames from config.yaml and reports them at startup", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));
  const runningFile = join(dir, ".running");
  await writeFile(
    join(dir, "config.yaml"),
    [
      `running_file: ${runningFile}`,
      "frames:",
      "  - name: art",
      '    trigger: "A painting."',
      "  - name: screenshot",
      '    trigger: "A screen capture."',
      "",
    ].join("\n"),
  );

  const { child, output } = spawnTagger(dir);

  try {
    await waitFor(() => output().includes("frame(s)"), 5000);
    assert.match(output(), /loaded config\.yaml: 2 frame\(s\); processing version 1\b/);
  } finally {
    child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});

test("quits immediately when .running already exists", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));
  const runningFile = join(dir, ".running");
  // A live pid: the marker must block a second run. (A dead pid is taken over, see running-marker.test.ts.)
  await writeFile(runningFile, `${process.pid}\n2026-01-01T00:00:00Z\n`);
  await writeFile(join(dir, "config.yaml"), `running_file: ${runningFile}\n`);

  const { child, output } = spawnTagger(dir);

  try {
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once("exit", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
    });
    assert.equal(code, 0, `output: ${output()}`);
    assert.equal(existsSync(runningFile), true, "existing marker must not be deleted");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loads the config file passed as an argument", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));
  const runningFile = join(dir, ".running");
  const configPath = join(dir, "tagger.yaml");
  await writeFile(configPath, `tagger_version: 9\nrunning_file: ${runningFile}\n`);

  const { child, output } = spawnTagger(dir, [configPath]);

  try {
    await waitFor(() => output().includes("frame(s)"), 5000);
    assert.ok(
      output().includes(`loaded ${configPath}: 0 frame(s); processing version 9`),
      `the startup log must name the argument: ${output()}`,
    );
  } finally {
    child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});

test("fails when the config file passed as an argument does not exist", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));
  const missing = join(dir, "nope.yaml");

  const { child, output } = spawnTagger(dir, [missing]);

  try {
    const [code] = await waitExit(child);
    assert.equal(code, 1, `output: ${output()}`);
    assert.match(output(), /config file not found/);
    assert.ok(output().includes(missing), `the error must name the path: ${output()}`);
    assert.equal(existsSync(join(dir, ".running")), false, "no marker before the config loads");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects more than one argument with a usage error", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));

  const { child, output } = spawnTagger(dir, ["one.yaml", "two.yaml"]);

  try {
    const [code] = await waitExit(child);
    assert.equal(code, 1);
    assert.match(output(), /usage: immich-tagger \[config-file\]/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("appends every log line to LOG_FILE when it is set", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));
  const logFile = join(dir, "tagger.log");

  // A missing config.yaml gives a fast, deterministic run with one ERROR line.
  const { child, output } = spawnTagger(dir, [], { LOG_FILE: logFile });

  try {
    const [code] = await waitExit(child);
    assert.equal(code, 1);
    const logged = await readFile(logFile, "utf8");
    assert.ok(logged.length > 0, "LOG_FILE must receive the log");
    assert.equal(logged, output(), "the file must mirror stdout exactly");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("warns and keeps logging to stdout when LOG_FILE cannot be opened", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-proc-"));
  const logFile = join(dir, "no", "such", "tagger.log");

  const { child, output } = spawnTagger(dir, [], { LOG_FILE: logFile });

  try {
    const [code] = await waitExit(child);
    assert.equal(code, 1);
    assert.match(output(), /LOG_FILE .* could not be opened/);
    assert.match(output(), /config file not found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});