/**
 * Version metadata helpers.
 *
 * The `immich-tagger:version` metadata marks how far an asset has been
 * processed. An asset is skipped only when the stored version is at least the
 * configured one; a missing or unreadable value means "process it".
 */

/** The numeric version stored in metadata, or undefined when unusable. */
export function storedVersion(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  // Immich metadata values must be JSON objects, so the marker is { version: N }.
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return storedVersion((value as Record<string, unknown>).version);
  }
  return undefined;
}

export function isCurrentVersion(value: unknown, configured: number): boolean {
  const stored = storedVersion(value);
  return stored !== undefined && stored >= configured;
}
