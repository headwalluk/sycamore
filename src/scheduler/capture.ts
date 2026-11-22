/**
 * Trigger-dispatch capture writer.
 *
 * Mirrors `src/tasks/capture.ts` (iteration captures) and the chat
 * socket's per-connection `/capture on` mechanism, but for Flow A
 * turns dispatched by the scheduler's trigger runner — event
 * triggers and any future gateway-originated ones.
 *
 * Filenames are prefixed with `trigger-` and tagged with short forms
 * of the conversation and trigger ids so trigger captures can be told
 * apart from chat and iteration captures at a glance:
 *
 *   trigger-a1b2c3d4-e5f6a7b8-2026-04-19T10-15-22-471Z-request.json
 *   trigger-a1b2c3d4-e5f6a7b8-2026-04-19T10-15-22-471Z-response.json
 *
 * Disabled by default — toggle via `[capture].triggers = true` in
 * `sycamore.toml`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "../lib/log.js";
import type { CanonicalRequest, CanonicalResponse } from "../providers/types.js";

export interface TriggerCaptureContext {
  /** When false, the writer is a no-op. */
  enabled: boolean;
  /** Directory for captured JSON files. Created on first write. */
  dir: string;
}

function shortId(uuid: string): string {
  return uuid.slice(0, 8);
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function captureBaseName(conversationId: string, triggerId: string): string {
  return `trigger-${shortId(conversationId)}-${shortId(triggerId)}-${timestamp()}`;
}

/**
 * Write a successful trigger dispatch's request + response pair. No-op
 * when the capture context is disabled.
 */
export function writeTriggerCapture(
  ctx: TriggerCaptureContext,
  conversationId: string,
  triggerId: string,
  request: CanonicalRequest,
  response: CanonicalResponse,
): void {
  if (!ctx.enabled) return;

  mkdirSync(ctx.dir, { recursive: true });
  const base = captureBaseName(conversationId, triggerId);

  writeFileSync(join(ctx.dir, `${base}-request.json`), JSON.stringify(request, null, 2), "utf-8");
  writeFileSync(join(ctx.dir, `${base}-response.json`), JSON.stringify(response, null, 2), "utf-8");

  log.debug("trigger capture: written", { base, dir: ctx.dir });
}

/**
 * Write a failed trigger dispatch's request + error pair. No-op when
 * the capture context is disabled. Mirrors the chat socket and
 * iteration writers' error shape so post-mortem tooling can be shared.
 */
export function writeTriggerCaptureError(
  ctx: TriggerCaptureContext,
  conversationId: string,
  triggerId: string,
  request: CanonicalRequest,
  err: unknown,
): void {
  if (!ctx.enabled) return;

  mkdirSync(ctx.dir, { recursive: true });
  const base = captureBaseName(conversationId, triggerId);

  const payload = {
    message: err instanceof Error ? err.message : String(err),
    name: err instanceof Error ? err.name : undefined,
    stack: err instanceof Error ? err.stack : undefined,
  };

  writeFileSync(join(ctx.dir, `${base}-request.json`), JSON.stringify(request, null, 2), "utf-8");
  writeFileSync(join(ctx.dir, `${base}-error.json`), JSON.stringify(payload, null, 2), "utf-8");

  log.debug("trigger capture: error written", { base, dir: ctx.dir });
}
