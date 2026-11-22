/**
 * Chat-attach image pipeline (M33.8c).
 *
 * Wraps the lower-level `extractImageAttachments` primitive with the
 * surface-layer capability gate:
 *
 *   1. If the allowlist is empty (operator-disabled), return a no-op
 *      success — text-only trigger, even if the message text contains
 *      image-like paths.
 *   2. Detect, scale, and load every accepted image path.
 *   3. If any images were loaded AND the resolved model can't see
 *      images, return a structured refusal with the operator-facing
 *      message wording the planning doc pins (line 129).
 *   4. Otherwise return the loaded images as ContentBlocks for the
 *      caller to attach to a HumanTrigger.
 *
 * Each surface (socket, HTTP) calls this once with its resolved model
 * alias + modalities, and routes the refusal back to the operator
 * through its own error channel (socket error frame, HTTP 400). The wording stays consistent
 * across surfaces because it's built here.
 *
 * Rejected paths (allowlist miss, missing file, wrong mime, scale
 * failure) are logged at info level inside `extractImageAttachments`
 * and additionally summarised here at debug. Surfacing rejections to
 * the operator is deferred — if the workflow surfaces a real UX gap
 * (e.g. silent allowlist misses confuse operators), the result type
 * has room to grow a `warning` field without breaking callers.
 */

import { log } from "../lib/log.js";
import {
  extractImageAttachments,
  type AttachmentExtractionOpts,
  type RejectedPath,
} from "../lib/image-attachments.js";
import { canSeeImages, type ModelModalities } from "../providers/model-modalities.js";
import type { ContentBlock } from "../providers/types.js";

export interface ApplyChatAttachOpts {
  /** The raw inbound text message from the operator. */
  text: string;
  /**
   * `[gateways.chat].inbound_media_paths` from TOML config. Empty
   * array → feature disabled (operator opt-out); `["/"]` → unrestricted.
   */
  allowlist: string[];
  /**
   * The resolved target's modalities, per `lookupTargetModalities`.
   * `undefined` (catalogue miss) treated as text-only — safe default
   * that errs on the side of refusing bytes rather than silently
   * shipping them to a model that might log them.
   */
  modelModalities: ModelModalities | undefined;
  /**
   * The resolved alias name (`"default"`, `"fast"`, etc). Used to
   * compose the refusal message — operators recognise aliases, not
   * provider/model pairs.
   */
  modelAlias: string;
  /**
   * Optional override for the lower-level extractor's `maxEdge`
   * (default lives in `image-scale.ts`). Used by tests.
   */
  maxEdge?: number;
}

export type ApplyChatAttachResult =
  | {
      kind: "ok";
      /**
       * Image blocks to attach to `HumanTrigger.contentBlocks`. Empty
       * when no paths were detected, the feature is disabled, or every
       * detected path was rejected.
       */
      contentBlocks: ContentBlock[];
      rejected: RejectedPath[];
    }
  | {
      kind: "refuse";
      /**
       * Operator-facing message describing the capability mismatch.
       * Caller routes this through its surface-specific error path.
       */
      refusalMessage: string;
    };

/**
 * Apply the chat-attach pipeline to an inbound text message. Surfaces
 * call this once per inbound message, before creating the HumanTrigger.
 */
export async function applyChatAttach(opts: ApplyChatAttachOpts): Promise<ApplyChatAttachResult> {
  // Operator opt-out: empty allowlist disables auto-detect entirely.
  // Image-extension paths in the text become normal text — the model
  // sees the path string, no bytes get loaded.
  if (opts.allowlist.length === 0) {
    return { kind: "ok", contentBlocks: [], rejected: [] };
  }

  const extractorOpts: AttachmentExtractionOpts = { allowlist: opts.allowlist };
  if (opts.maxEdge !== undefined) extractorOpts.maxEdge = opts.maxEdge;

  const { images, rejected } = await extractImageAttachments(opts.text, extractorOpts);

  if (rejected.length > 0) {
    log.debug("chat-attach: rejected paths", {
      modelAlias: opts.modelAlias,
      accepted: images.length,
      rejected: rejected.length,
    });
  }

  if (images.length === 0) {
    // No images loaded — either no paths in the text, or every detected
    // path was rejected. Either way the trigger stays text-only; the
    // operator sees no behavioural change versus pre-M33.8.
    return { kind: "ok", contentBlocks: [], rejected };
  }

  if (!canSeeImages(opts.modelModalities)) {
    log.info("chat-attach: refusing image attach to non-vision model", {
      modelAlias: opts.modelAlias,
      modalities: opts.modelModalities ?? "(unknown)",
      imageCount: images.length,
    });
    return { kind: "refuse", refusalMessage: buildRefusalMessage(opts.modelAlias, images.length) };
  }

  return { kind: "ok", contentBlocks: images, rejected };
}

function buildRefusalMessage(modelAlias: string, imageCount: number): string {
  const noun = imageCount === 1 ? "an image" : `${imageCount} images`;
  return (
    `You attached ${noun} but the current model (\`${modelAlias}\`) is text-only. ` +
    `Switch with /model <alias> and resend.`
  );
}
