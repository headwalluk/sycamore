/**
 * Tests for the trigger-capture writer.
 *
 * Parallels `tests/tasks-capture.test.ts`. The writer is a small
 * focused helper extracted from the trigger runner so it can be
 * exercised without spinning up a scheduler / provider stack. Pins
 * the file-naming convention (`trigger-<convShort>-<triggerShort>-`),
 * the no-op semantics when disabled, and the error-payload shape.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  writeTriggerCapture,
  writeTriggerCaptureError,
  type TriggerCaptureContext,
} from "../src/scheduler/capture.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";

const CONV_ID = "a1b2c3d4-571a-414d-8de8-14bc6dd38238";
const TRIGGER_ID = "e5f6a7b8-ba2b-4f38-80f4-ad6553bb4671";

function fakeRequest(): CanonicalRequest {
  return {
    target: { provider: "anthropic", model: "claude-sonnet-4-6" },
    system: [{ text: "system block" }],
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    maxTokens: 1024,
  };
}

function fakeResponse(): CanonicalResponse {
  return {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    content: [{ type: "text", text: "ok" }],
    stopReason: "end_turn",
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

describe("writeTriggerCapture", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sycamore-trigger-capture-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is a no-op when disabled", () => {
    const ctx: TriggerCaptureContext = { enabled: false, dir };
    writeTriggerCapture(ctx, CONV_ID, TRIGGER_ID, fakeRequest(), fakeResponse());
    expect(readdirSync(dir)).toEqual([]);
  });

  it("writes a request + response pair when enabled", () => {
    const ctx: TriggerCaptureContext = { enabled: true, dir };
    writeTriggerCapture(ctx, CONV_ID, TRIGGER_ID, fakeRequest(), fakeResponse());

    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/-request\.json$/);
    expect(files[1]).toMatch(/-response\.json$/);

    const base0 = files[0].replace(/-request\.json$/, "");
    const base1 = files[1].replace(/-response\.json$/, "");
    expect(base0).toBe(base1);
  });

  it("uses the trigger- prefix and short conversation/trigger ids in the filename", () => {
    const ctx: TriggerCaptureContext = { enabled: true, dir };
    writeTriggerCapture(ctx, CONV_ID, TRIGGER_ID, fakeRequest(), fakeResponse());

    const requestFile = readdirSync(dir).find((f) => f.endsWith("-request.json"));
    expect(requestFile).toBeDefined();
    // `trigger-a1b2c3d4-e5f6a7b8-<timestamp>-request.json`
    expect(requestFile).toMatch(/^trigger-a1b2c3d4-e5f6a7b8-/);
  });

  it("creates the captures dir if it doesn't exist yet", () => {
    const nestedDir = join(dir, "doesnt-exist-yet");
    expect(existsSync(nestedDir)).toBe(false);

    const ctx: TriggerCaptureContext = { enabled: true, dir: nestedDir };
    writeTriggerCapture(ctx, CONV_ID, TRIGGER_ID, fakeRequest(), fakeResponse());

    expect(existsSync(nestedDir)).toBe(true);
    expect(readdirSync(nestedDir)).toHaveLength(2);
  });

  it("serialises the request and response as readable JSON", () => {
    const ctx: TriggerCaptureContext = { enabled: true, dir };
    writeTriggerCapture(ctx, CONV_ID, TRIGGER_ID, fakeRequest(), fakeResponse());

    const requestFile = readdirSync(dir).find((f) => f.endsWith("-request.json"))!;
    const parsed = JSON.parse(readFileSync(join(dir, requestFile), "utf-8"));
    expect(parsed.target.model).toBe("claude-sonnet-4-6");
    expect(parsed.messages[0].content).toBe("hello");
  });
});

describe("writeTriggerCaptureError", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sycamore-trigger-capture-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is a no-op when disabled", () => {
    const ctx: TriggerCaptureContext = { enabled: false, dir };
    writeTriggerCaptureError(ctx, CONV_ID, TRIGGER_ID, fakeRequest(), new Error("boom"));
    expect(readdirSync(dir)).toEqual([]);
  });

  it("writes a request + error pair, with the error payload carrying message + name + stack", () => {
    const ctx: TriggerCaptureContext = { enabled: true, dir };
    const err = new Error("PROVIDER_TIMEOUT");
    writeTriggerCaptureError(ctx, CONV_ID, TRIGGER_ID, fakeRequest(), err);

    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(2);
    expect(files.some((f) => f.endsWith("-request.json"))).toBe(true);
    const errorFile = files.find((f) => f.endsWith("-error.json"))!;
    const payload = JSON.parse(readFileSync(join(dir, errorFile), "utf-8"));
    expect(payload.message).toBe("PROVIDER_TIMEOUT");
    expect(payload.name).toBe("Error");
    expect(typeof payload.stack).toBe("string");
  });

  it("handles non-Error rejection values", () => {
    const ctx: TriggerCaptureContext = { enabled: true, dir };
    writeTriggerCaptureError(ctx, CONV_ID, TRIGGER_ID, fakeRequest(), "string rejection");

    const errorFile = readdirSync(dir).find((f) => f.endsWith("-error.json"))!;
    const payload = JSON.parse(readFileSync(join(dir, errorFile), "utf-8"));
    expect(payload.message).toBe("string rejection");
    expect(payload.name).toBeUndefined();
    expect(payload.stack).toBeUndefined();
  });
});
