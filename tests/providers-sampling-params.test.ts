import { describe, it, expect } from "vitest";
import {
  dropsSamplingParams,
  MODELS_WITHOUT_SAMPLING_PARAMS,
} from "../src/providers/sampling-params.js";

describe("dropsSamplingParams", () => {
  it("returns true for Opus 4.7 (the first deprecated family)", () => {
    expect(dropsSamplingParams("claude-opus-4-7")).toBe(true);
  });

  it("returns true for Opus 4.8", () => {
    expect(dropsSamplingParams("claude-opus-4-8")).toBe(true);
  });

  it("returns true for Sonnet 5", () => {
    expect(dropsSamplingParams("claude-sonnet-5")).toBe(true);
  });

  it("returns true for Fable 5 (a Claude 5 model born rejecting the params)", () => {
    expect(dropsSamplingParams("claude-fable-5")).toBe(true);
  });

  it("returns true for Sonnet 5.5, Opus 5 and Opus 5.5", () => {
    expect(dropsSamplingParams("claude-sonnet-5-5")).toBe(true);
    expect(dropsSamplingParams("claude-opus-5")).toBe(true);
    expect(dropsSamplingParams("claude-opus-5-5")).toBe(true);
  });

  it("returns true for Haiku 5.5", () => {
    expect(dropsSamplingParams("claude-haiku-5-5")).toBe(true);
  });

  it("returns true for dated Sonnet 5 model ids", () => {
    expect(dropsSamplingParams("claude-sonnet-5-20260101")).toBe(true);
  });

  it("matches case-insensitively", () => {
    expect(dropsSamplingParams("Claude-Opus-4-8")).toBe(true);
  });

  it("returns false for Sonnet 4.6 (still accepts sampling params)", () => {
    expect(dropsSamplingParams("claude-sonnet-4-6")).toBe(false);
  });

  it("returns false for Haiku 4.5", () => {
    expect(dropsSamplingParams("claude-haiku-4-5")).toBe(false);
  });

  it("returns false for Opus 4.6 (older than the deprecation boundary)", () => {
    expect(dropsSamplingParams("claude-opus-4-6")).toBe(false);
  });

  it("returns false for Sonnet 4.5 despite the trailing -5 (a Claude 4 model)", () => {
    expect(dropsSamplingParams("claude-sonnet-4-5-20250929")).toBe(false);
  });

  it("returns false for Opus 4.5 despite the trailing -5 (a Claude 4 model)", () => {
    expect(dropsSamplingParams("claude-opus-4-5-20251101")).toBe(false);
  });

  it("returns false for an unrelated third-party model", () => {
    expect(dropsSamplingParams("meta-llama/llama-3.3-70b-instruct")).toBe(false);
  });

  it("returns false for an empty string", () => {
    expect(dropsSamplingParams("")).toBe(false);
  });

  it("keeps the family list non-empty as a guard against accidental deletion", () => {
    expect(MODELS_WITHOUT_SAMPLING_PARAMS.length).toBeGreaterThan(0);
  });
});
