import { isDuplicateError } from "./http.js";
import type { AlbumDto, ImmichClient } from "./immich.js";
import type { Logger } from "./logger.js";

/** Case-insensitive album lookup with a cache, like TagResolver does for tags. */
export class AlbumResolver {
  private readonly byName = new Map<string, AlbumDto>();
  /** Creates already in flight, keyed by lowercase name, so concurrent assets share one. */
  private readonly creating = new Map<string, Promise<AlbumDto>>();
  private loaded = false;

  constructor(
    private readonly immich: Pick<ImmichClient, "listAlbums" | "createAlbum" | "addAssetsToAlbum">,
    private readonly logger: Logger,
  ) {}

  async load(): Promise<void> {
    const albums = await this.immich.listAlbums();
    this.byName.clear();
    for (const album of albums) {
      const key = album.albumName.toLowerCase();
      if (!this.byName.has(key)) {
        this.byName.set(key, album);
      } else {
        // Immich allows two albums with the same name; keep the first and say so.
        this.logger.warn(`duplicate album name "${album.albumName}"; keeping the first`);
      }
    }
    this.loaded = true;
  }

  async ensure(name: string): Promise<string> {
    return (await this.findOrCreate(name)).id;
  }

  /** Ensures the album exists and adds one asset to it. */
  async add(assetId: string, name: string): Promise<string> {
    const albumId = await this.ensure(name);
    await this.immich.addAssetsToAlbum(albumId, [assetId]);
    return albumId;
  }

  private async findOrCreate(name: string): Promise<AlbumDto> {
    if (!this.loaded) {
      await this.load();
    }
    const key = name.toLowerCase();
    const known = this.byName.get(key);
    if (known) {
      return known;
    }
    // With LLM_CONCURRENCY > 1 several assets reach this point before the first
    // create finishes, so they must join it instead of filing one album each.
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

  private async create(name: string, key: string): Promise<AlbumDto> {
    let album: AlbumDto;
    try {
      album = await this.immich.createAlbum(name);
    } catch (error) {
      if (!isDuplicateError(error)) {
        throw error;
      }
      // Someone else created it between our list and our create.
      await this.load();
      const existing = this.byName.get(key);
      if (!existing) {
        throw error;
      }
      return existing;
    }
    this.byName.set(key, album);
    return album;
  }
}
