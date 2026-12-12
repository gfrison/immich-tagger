import { isDuplicateError } from "./http.js";
import type { ImmichClient, TagDto } from "./immich.js";
import type { Logger } from "./logger.js";

function tagName(tag: TagDto): string {
  return tag.value ?? tag.name;
}

export class TagResolver {
  private readonly byName = new Map<string, TagDto>();
  /** Creates already in flight, keyed by lowercase name, so concurrent assets share one. */
  private readonly creating = new Map<string, Promise<TagDto>>();
  private loaded = false;

  constructor(
    private readonly immich: Pick<ImmichClient, "listTags" | "createTag" | "tagAssets">,
    private readonly logger: Logger,
  ) {}

  async load(): Promise<void> {
    const tags = await this.immich.listTags();
    this.byName.clear();
    for (const tag of tags) {
      const key = tagName(tag).toLowerCase();
      if (!this.byName.has(key)) {
        this.byName.set(key, tag);
      } else {
        this.logger.warn(`duplicate tag name differing only by case: "${tagName(tag)}"`);
      }
    }
    this.loaded = true;
  }

  vocabulary(limit: number): string[] {
    return [...this.byName.values()]
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
      .map(tagName)
      .slice(0, limit);
  }

  async ensure(names: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const name of names) {
      ids.push((await this.findOrCreate(name)).id);
    }
    return ids;
  }

  async attach(assetId: string, tagIds: string[]): Promise<void> {
    if (tagIds.length === 0) {
      return;
    }
    await this.immich.tagAssets(assetId, tagIds);
  }

  private async findOrCreate(name: string): Promise<TagDto> {
    if (!this.loaded) {
      await this.load();
    }
    const key = name.toLowerCase();
    const known = this.byName.get(key);
    if (known) {
      return known;
    }
    // With LLM_CONCURRENCY > 1 several assets ask for the same new tag before the
    // first create finishes, so they must join it instead of creating one each.
    const inFlight = this.creating.get(key);
    if (inFlight) {
      return inFlight;
    }
    const created = this.create(name, key);
    this.creating.set(key, created);
    try {
      return await created;
    } finally {
      this.creating.delete(key);
    }
  }

  private async create(name: string, key: string): Promise<TagDto> {
    let tag: TagDto;
    try {
      tag = await this.immich.createTag(name);
    } catch (error) {
      if (!isDuplicateError(error)) {
        throw error;
      }
      // Another run created it between our list and our create.
      await this.load();
      const existing = this.byName.get(key);
      if (!existing) {
        throw error;
      }
      return existing;
    }
    this.byName.set(key, tag);
    return tag;
  }
}
