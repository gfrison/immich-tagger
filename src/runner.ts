import type { Config } from "./config.js";
import { AlbumResolver } from "./albums.js";
import { resolveFrameActions, type Frame } from "./frames.js";
import { isNotFound, isPermissionDenied, missingPermissionName, PermissionError } from "./http.js";
import type { Asset, ImmichClient } from "./immich.js";
import type { LlmClient, LlmUsage } from "./llm.js";
import type { Logger } from "./logger.js";
import { LocationResolver, formatLocation } from "./location.js";
import { normalizeTag, parseLlmResponse } from "./parser.js";
import { buildPrompt } from "./prompt.js";
import { fileQueue, memoryQueue, type QueueEntry, type WorkQueue } from "./queue.js";
import { TagResolver } from "./tags.js";
import { isCurrentVersion } from "./version.js";

export type StopReason = "fully-visited" | "max-buckets" | "exhausted" | "retry-later" | "dry-run";

export interface RunSummary {
  bucketsScanned: number;
  assetsScanned: number;
  /** Assets skipped because their stored version is already current. */
  versionSkipped: number;
  queued: number;
  processed: number;
  llmCalls: number;
  errors: number;
  pendingRemaining: number;
  stopReason: StopReason;
}

export interface RunnerDeps {
  config: Config;
  immich: ImmichClient;
  llm: LlmClient;
  tags: TagResolver;
  locations: LocationResolver;
  basePrompt: string;
  model: string;
  logger: Logger;
  /** Configured frames; none means the old tag/description behavior. */
  frames?: Frame[];
  /** Processing version override; defaults to the config's tagger_version. */
  taggerVersion?: number;
}

type ExistingDescription = string | null | undefined;

function existingDescription(asset: Asset): ExistingDescription {
  if (typeof asset.description === "string") {
    return asset.description;
  }
  if (asset.description === null) {
    return null;
  }
  const exifDescription = asset.exifInfo?.description;
  if (typeof exifDescription === "string") {
    return exifDescription;
  }
  if (exifDescription === null) {
    return null;
  }
  return undefined;
}

function shouldWriteDescription(existing: ExistingDescription, overwrite: boolean): boolean {
  if (existing === undefined) {
    return overwrite;
  }
  if (existing === null || existing.trim() === "") {
    return true;
  }
  return overwrite;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function permissionMessage(error: unknown): string {
  const permission = missingPermissionName(error);
  return permission
    ? `the Immich API key is missing the "${permission}" permission; recreate it with the permissions listed in docs/configuration.md`
    : `the Immich API key was rejected: ${errorMessage(error)}`;
}

/** A scoped key fails identically for every asset, so one 403 ends the run. */
function permissionAbort(error: unknown): PermissionError | undefined {
  return isPermissionDenied(error) ? new PermissionError(permissionMessage(error)) : undefined;
}

export async function run(deps: RunnerDeps): Promise<RunSummary> {
  const { config, immich, llm, tags, locations, basePrompt, model, logger } = deps;
  const frames = deps.frames ?? [];
  const taggerVersion = deps.taggerVersion ?? config.taggerVersion;
  const albums = new AlbumResolver(immich, logger);
  // A dry run works from an in-memory queue so it cannot create, delete or age a
  // single file in the real .pending directory.
  const queue: WorkQueue = config.dryRun ? memoryQueue() : fileQueue(config.pendingDir);

  await tags.load();
  await queue.ensure();

  const summary: RunSummary = {
    bucketsScanned: 0,
    assetsScanned: 0,
    versionSkipped: 0,
    queued: 0,
    processed: 0,
    llmCalls: 0,
    errors: 0,
    pendingRemaining: 0,
    stopReason: "exhausted",
  };

  // Assets dropped during this run (deleted, or a permanently missing thumbnail).
  // They stay below the current version, so without this guard the next fetch would re-enqueue
  // them and the drain/fetch loop would never terminate.
  const dropped = new Set<string>();

  // Buckets, assets and version skips are counted once per run: a fetch pass can
  // look at the same bucket or asset again after the queue has drained.
  const scannedBuckets = new Set<string>();
  const scannedAssets = new Set<string>();
  const skippedAssets = new Set<string>();

  async function fetchIntoQueue(): Promise<{ added: number; stop?: StopReason }> {
    let added = 0;
    let stop: StopReason | undefined;
    const buckets = await immich.listBuckets({ order: config.scanOrder, visibility: config.visibility });
    logger.info(
      `timeline fetch: ${buckets.length} bucket(s), order=${config.scanOrder}, first=${buckets[0]?.timeBucket ?? "-"}`,
    );

    for (const bucket of buckets) {
      if (config.maxBuckets !== undefined && summary.bucketsScanned >= config.maxBuckets) {
        stop = "max-buckets";
        logger.info(`reached MAX_BUCKETS=${config.maxBuckets}; stopping the fetch`);
        break;
      }

      scannedBuckets.add(bucket.timeBucket);
      summary.bucketsScanned = scannedBuckets.size;
      const assets = (
        await immich.listAssets(bucket.timeBucket, {
          order: config.scanOrder,
          visibility: config.visibility,
        })
      ).filter((asset) => config.assetTypes.includes(String(asset.type).toUpperCase()));

      logger.info(
        `bucket ${bucket.timeBucket}: ${assets.length} of ${bucket.count ?? "?"} asset(s) pass the type filter`,
      );
      if (assets.length === 0) {
        continue;
      }

      let allVisited = true;
      for (const asset of assets) {
        if (dropped.has(asset.id)) {
          // A dropped asset is not visited, so this bucket is not "fully visited".
          allVisited = false;
          continue;
        }
        scannedAssets.add(asset.id);
        summary.assetsScanned = scannedAssets.size;

        let stored: unknown;
        try {
          stored = await immich.getMetadata(asset.id, config.versionKey);
        } catch (error) {
          const abort = permissionAbort(error);
          if (abort) {
            logger.error(`aborted: ${abort.message}`);
            throw abort;
          }
          summary.errors += 1;
          allVisited = false;
          logger.error(`metadata check failed for ${asset.id}: ${errorMessage(error)}`);
          continue;
        }

        if (isCurrentVersion(stored, taggerVersion)) {
          skippedAssets.add(asset.id);
          summary.versionSkipped = skippedAssets.size;
          await queue.remove(asset.id);
          continue;
        }

        allVisited = false;
        try {
          if (await queue.enqueue(asset.id)) {
            added += 1;
            summary.queued += 1;
          }
        } catch (error) {
          summary.errors += 1;
          logger.error(`could not queue ${asset.id}: ${errorMessage(error)}`);
        }
      }

      if (allVisited && config.stopOnVisitedBucket) {
        stop = "fully-visited";
        logger.info(`fetch stop: bucket ${bucket.timeBucket} is fully visited`);
        break;
      }
    }

    // One summary per fetch pass instead of a line per queued asset id.
    if (added > 0) {
      logger.info(
        `fetch: ${added} new asset(s) to process; queue: ${(await queue.read()).length} asset(s) pending`,
      );
    }
    return { added, stop };
  }

  async function recordFailure(id: string, attempts: number, error: unknown): Promise<void> {
    const abort = permissionAbort(error);
    if (abort) {
      logger.error(`aborted: ${abort.message}`);
      throw abort;
    }
    const next = attempts + 1;
    summary.errors += 1;
    // In a dry run this lands in the in-memory queue, so repeated dry runs can
    // never exhaust an asset that a later real run still has to process.
    try {
      await queue.setAttempts(id, next);
    } catch (writeError) {
      logger.error(`could not record attempts for ${id}: ${errorMessage(writeError)}`);
    }
    logger.error(`processing failed for ${id} (attempt ${next}/${config.maxAttempts}): ${errorMessage(error)}`);
  }

  async function dropFromQueue(id: string, reason: string): Promise<void> {
    dropped.add(id);
    await queue.remove(id);
    logger.warn(`dropped ${id} from the queue: ${reason}`);
  }

  async function handleEntry(entry: QueueEntry): Promise<void> {
    const id = entry.id;

    let stored: unknown;
    try {
      stored = await immich.getMetadata(id, config.versionKey);
    } catch (error) {
      await recordFailure(id, entry.attempts, error);
      return;
    }
    if (isCurrentVersion(stored, taggerVersion)) {
      skippedAssets.add(id);
      summary.versionSkipped = skippedAssets.size;
      await queue.remove(id);
      logger.info(`SKIP ${id} already has ${config.versionKey} >= ${taggerVersion}`);
      return;
    }

    let asset: Asset;
    try {
      asset = await immich.getAsset(id);
    } catch (error) {
      if (isNotFound(error)) {
        await dropFromQueue(id, "asset no longer exists");
        return;
      }
      await recordFailure(id, entry.attempts, error);
      return;
    }

    let thumbnail: { data: Buffer; contentType: string };
    try {
      thumbnail = await immich.getThumbnail(id, config.thumbnailSize);
    } catch (error) {
      if (isNotFound(error)) {
        await dropFromQueue(id, "thumbnail no longer exists");
        return;
      }
      await recordFailure(id, entry.attempts, error);
      return;
    }

    try {
      const location = await locations.resolve(asset);
      const prompt = buildPrompt(basePrompt, {
        existingTags: tags.vocabulary(config.tagVocabLimit),
        vocabLimit: config.tagVocabLimit,
        location: formatLocation(location),
        frames,
      });

      summary.llmCalls += 1;
      let usage: LlmUsage | undefined;
      const llmStarted = performance.now();
      const raw = await llm.chatWithImage({
        image: thumbnail.data,
        mimeType: thumbnail.contentType,
        prompt,
        model,
        maxTokens: config.llmMaxTokens,
        temperature: config.llmTemperature,
        reasoningEffort: config.llmReasoningEffort,
        chatTemplateKwargs: config.llmChatTemplateKwargs,
        onUsage: (reported) => {
          usage = reported;
        },
      });
      const llmSeconds = (performance.now() - llmStarted) / 1000;

      const result = parseLlmResponse(raw, {
        maxTags: config.maxTags,
        maxDescriptionWords: config.maxDescriptionWords,
        maxTagLength: config.maxTagLength,
        frames,
      });
      const actions = resolveFrameActions(frames, result.frames);
      const allTags = [...result.tags];
      for (const rawTag of actions.tags) {
        const tag = normalizeTag(rawTag, config.maxTagLength);
        if (tag !== "" && !allTags.includes(tag)) {
          allTags.push(tag);
        }
      }

      const tokens =
        usage?.promptTokens === undefined && usage?.completionTokens === undefined
          ? ""
          : ` in=${usage?.promptTokens ?? "?"} out=${usage?.completionTokens ?? "?"}`;
      const frameScores = frames
        .map((frame) => {
          const score = result.frames[frame.name];
          return `${frame.name}=${score === undefined ? "-" : score.toFixed(2)}`;
        })
        .join(" ");
      logger.info(
        `LLM ${id} ${llmSeconds.toFixed(2)}s${tokens} tags=${result.tags.length} [${result.tags.join(", ")}]` +
          ` description="${result.description}"` +
          // Only when frames are configured, so the line stays the short old shape otherwise.
          (frames.length > 0 ? ` frames=[${frameScores}]` : ""),
      );
      if (frames.length > 0) {
        const matched = actions.matched.map((match) => match.frame.name);
        logger.info(`FRAMES ${id} matched=[${matched.join(", ")}]`);
      }

      if (config.dryRun) {
        logger.info(`DRY-RUN would write description and ${allTags.length} tag(s) for ${id}`);
        if (actions.album) {
          logger.info(`DRY-RUN would add ${id} to album "${actions.album}"`);
        }
        if (actions.archive === true) {
          logger.info(`DRY-RUN would archive ${id}`);
        }
        if (actions.delete === true) {
          logger.info(`DRY-RUN would move ${id} to the trash`);
        }
        // The asset was handled, only nothing was written, so it counts as
        // processed. The DONE line would otherwise always report processed=0.
        summary.processed += 1;
        return;
      }

      // Deleting is terminal: the asset goes to the trash and no other frame
      // action or tag write is attempted on it.
      if (actions.delete === true) {
        await immich.trashAsset(id);
        logger.info(`TRASHED ${id}`);
        await queue.remove(id);
        summary.processed += 1;
        return;
      }

      const existing = existingDescription(asset);
      if (shouldWriteDescription(existing, config.overwriteDescription)) {
        await immich.updateDescription(id, result.description);
        logger.info(`WROTE description for ${id}`);
      } else if (existing === undefined) {
        logger.warn(`description unknown for ${id}; keeping it (set OVERWRITE_DESCRIPTION=true to force)`);
      } else {
        logger.info(`KEEP existing description for ${id}`);
      }

      const tagIds = await tags.ensure(allTags);
      await tags.attach(id, tagIds);
      if (tagIds.length > 0) {
        logger.info(`WROTE ${tagIds.length} tag(s) for ${id}`);
      }

      if (actions.album) {
        await albums.add(id, actions.album);
        logger.info(`WROTE album "${actions.album}" for ${id}`);
      }
      if (actions.archive === true) {
        await immich.archiveAsset(id);
        logger.info(`ARCHIVED ${id}`);
      }

      await immich.setMetadata(id, config.versionKey, { version: taggerVersion });
      logger.info(`MARKED ${id} as version ${taggerVersion}`);

      await queue.remove(id);
      summary.processed += 1;
    } catch (error) {
      await recordFailure(id, entry.attempts, error);
    }
  }

  /** Processes queue entries with up to LLM_CONCURRENCY assets in flight. */
  async function drain(entries: QueueEntry[]): Promise<void> {
    let next = 0;
    let done = 0;
    const worker = async (): Promise<void> => {
      while (next < entries.length) {
        const entry = entries[next]!;
        next += 1;
        await handleEntry(entry);
        done += 1;
        // Snapshot the counters before the next await, or concurrent workers all
        // report the final numbers instead of the state at their own completion.
        const snapshot =
          `done=${done}/${entries.length} processed=${summary.processed} errors=${summary.errors}`;
        // One queue read per asset, negligible next to an LLM call, and accurate
        // even when failed assets stay in the queue.
        const remaining = (await queue.read()).length;
        logger.info(`PROGRESS ${snapshot} remaining=${remaining}`);
      }
    };
    const workers = Math.min(config.llmConcurrency, entries.length);
    await Promise.all(Array.from({ length: workers }, worker));
  }

  for (;;) {
    const entries = await queue.read();

    if (entries.length === 0) {
      const fetched = await fetchIntoQueue();
      if (fetched.added === 0) {
        summary.stopReason = fetched.stop ?? "exhausted";
        break;
      }
      continue;
    }

    const runnable = entries.filter((entry) => entry.attempts < config.maxAttempts);
    if (runnable.length === 0) {
      const fetched = await fetchIntoQueue();
      if (fetched.added === 0) {
        summary.stopReason = fetched.stop ?? "exhausted";
        break;
      }
      continue;
    }

    await drain(runnable);

    if (config.dryRun) {
      summary.stopReason = "dry-run";
      break;
    }

    const remaining = await queue.read();
    if (remaining.some((entry) => entry.attempts < config.maxAttempts)) {
      summary.stopReason = "retry-later";
      break;
    }
  }

  summary.pendingRemaining = (await queue.read()).length;
  return summary;
}
