/**
 * Canonical model-modality type + runtime predicate (M33.2).
 *
 * Lives in its own zero-dependency module so that `src/config/toml.ts`
 * can validate operator-supplied values without dragging the rest of
 * the providers tree (which transitively reaches the logger and back
 * into config) through the load order at module init.
 *
 * The four variants leave room for audio without committing the v1.0
 * codebase to it — `"text+audio"` and `"text+image+audio"` exist in the
 * type but no provider adapter wires them up until the first audio-
 * capable provider is added.
 */

export type ModelModalities = "text" | "text+image" | "text+image+audio" | "text+audio";

const MODEL_MODALITIES: readonly ModelModalities[] = [
  "text",
  "text+image",
  "text+image+audio",
  "text+audio",
] as const;

/** Runtime type guard for `ModelModalities`. Used by the TOML parser. */
export function isModelModalities(value: unknown): value is ModelModalities {
  return typeof value === "string" && (MODEL_MODALITIES as readonly string[]).includes(value);
}

/**
 * Whether the resolved model accepts image content. `undefined` is
 * treated as text-only — safe default that refuses bytes rather than
 * shipping them to a model the catalogue hasn't characterised. Used by
 * every vision-emitting tool / surface (chat-attach receiver,
 * `file_read`) to gate at the boundary before bytes ride into
 * the request. Added in M33.10.
 */
export function canSeeImages(modalities: ModelModalities | undefined): boolean {
  if (modalities === undefined) return false;
  return modalities === "text+image" || modalities === "text+image+audio";
}
