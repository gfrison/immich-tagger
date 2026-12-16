#!/usr/bin/env node
import { CONFIG_FILE, ConfigError, loadConfig, type Config } from "./config.js";
import { frameActionNeeds } from "./frames.js";
import { createHttpClient } from "./http.js";
import { createImmichClient, extraPermissionsForActions, missingPermissions, type ImmichClient } from "./immich.js";
import { createLlmClient, resolveModel, TaskQueue } from "./llm.js";
import { LocationResolver } from "./location.js";
import { consoleLogger, type Logger } from "./logger.js";
import { loadPrompt } from "./prompt.js";
import { acquireRunningMarker, readRunningMarker } from "./running-marker.js";
import { run } from "./runner.js";
import { TagResolver } from "./tags.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Immich 4 scopes API keys, so say up front which permissions are missing. */
async function checkApiKey(immich: ImmichClient, logger: Logger, extraRequired: string[] = []): Promise<void> {
  let info;
  try {
    info = await immich.getApiKeyInfo();
  } catch (error) {
    logger.warn(`could not read API key permissions: ${errorMessage(error)}`);
    return;
  }
  const name = info.name ?? "current";
  const { required, optional } = missingPermissions(info.permissions, extraRequired);
  if (required.length > 0) {
    logger.warn(`API key "${name}" is missing permission(s): ${required.join(", ")}`);
  }
  if (optional.length > 0) {
    logger.warn(`API key "${name}" is missing optional permission(s): ${optional.join(", ")} (no location context)`);
  }
  if (required.length === 0 && optional.length === 0) {
    logger.info(`API key "${name}" covers the permissions this tool needs`);
  }
}

function installCleanup(logger: Logger, remove: () => void): void {
  process.once("exit", remove);
  const signals: Array<[NodeJS.Signals, number]> = [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ];
  for (const [signal, code] of signals) {
    process.once(signal, () => {
      logger.warn(`received ${signal}; shutting down`);
      remove();
      process.exit(code);
    });
  }
}

async function main(): Promise<number> {
  const startedAt = Date.now();
  const logFile = process.env.LOG_FILE?.trim() || undefined;
  const logger = consoleLogger(logFile);

  // The only argument is an optional path to the config file; the default is
  // config.yaml in the working directory.
  const args = process.argv.slice(2);
  if (args.length > 1) {
    logger.error(`usage: immich-tagger [config-file]; got ${args.length} arguments: ${args.join(" ")}`);
    return 1;
  }
  const configPath = args[0];
  if (configPath !== undefined && configPath.startsWith("-")) {
    logger.error(`unknown option ${configPath}; usage: immich-tagger [config-file]`);
    return 1;
  }

  let config: Config;
  try {
    config = await loadConfig(process.env, configPath ?? CONFIG_FILE);
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error(error.message);
      return 1;
    }
    throw error;
  }
  logger.info(
    `loaded ${configPath ?? CONFIG_FILE}: ${config.frames.length} frame(s); processing version ${config.taggerVersion}`,
  );

  const marker = acquireRunningMarker(config.runningFile, { warn: (message) => logger.warn(message) });
  if (!marker) {
    const info = readRunningMarker(config.runningFile);
    const holder =
      info?.pid === undefined
        ? ""
        : ` (pid ${info.pid}${info.startedAt ? `, started ${info.startedAt}` : ""})`;
    logger.info(
      `.running marker present at ${config.runningFile}${holder}; another run is active. Exiting.`,
    );
    return 0;
  }
  installCleanup(logger, () => marker.remove());

  const frames = config.frames;

  try {
    const immichHttp = createHttpClient({
      baseUrl: config.immichHome,
      headers: { "x-api-key": config.immichToken },
      timeoutMs: config.immichTimeoutMs,
      maxRetries: config.httpMaxRetries,
      retryBaseMs: config.retryBaseMs,
      logger,
    });
    const llmHttp = createHttpClient({
      baseUrl: config.llmBaseUrl,
      headers: config.llmApiKey ? { authorization: `Bearer ${config.llmApiKey}` } : {},
      timeoutMs: config.llmTimeoutMs,
      maxRetries: config.httpMaxRetries,
      retryBaseMs: config.retryBaseMs,
      logger,
    });

    const immich = createImmichClient(immichHttp);
    await checkApiKey(immich, logger, extraPermissionsForActions(frameActionNeeds(frames)));
    const llm = createLlmClient({ http: llmHttp, queue: new TaskQueue(config.llmConcurrency) });
    const model = await resolveModel(llmHttp, config.llmModel, logger);
    logger.info(`using LLM model "${model}" at ${config.llmBaseUrl} (concurrency ${config.llmConcurrency})`);

    const tags = new TagResolver(immich, logger);
    const locations = new LocationResolver(immich, logger);
    const basePrompt = await loadPrompt(config.llmPromptFile);

    const summary = await run({
      config,
      immich,
      llm,
      tags,
      locations,
      basePrompt,
      model,
      logger,
      frames,
    });

    logger.info(
      `DONE buckets=${summary.bucketsScanned} assets=${summary.assetsScanned} ` +
        `skipped=${summary.versionSkipped} processed=${summary.processed} ` +
        `llmCalls=${summary.llmCalls} errors=${summary.errors} stop=${summary.stopReason} ` +
        `elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
    );
    return summary.errors > 0 ? 1 : 0;
  } catch (error) {
    logger.error(`fatal: ${errorMessage(error)}`);
    return 1;
  } finally {
    marker.remove();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    // Stdout only, like every other log line.
    console.log(errorMessage(error));
    process.exitCode = 1;
  });
