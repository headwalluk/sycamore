import { describe, it, expect, beforeEach } from "vitest";
import { InMemorySecretsBackend } from "../src/secrets/in-memory-backend.js";

describe("InMemorySecretsBackend", () => {
  let backend: InMemorySecretsBackend;

  beforeEach(() => {
    backend = new InMemorySecretsBackend();
  });

  // ── set + get round-trip ─────────────────────────────────────────

  it("round-trips a stored secret via get", async () => {
    await backend.set("vulnz_password", "hunter2", "vulnz.net WP Application Password");
    const entry = await backend.get("vulnz_password");
    expect(entry).not.toBeNull();
    expect(entry!.name).toBe("vulnz_password");
    expect(entry!.value).toBe("hunter2");
    expect(entry!.label).toBe("vulnz.net WP Application Password");
  });

  it("populates createdAt and updatedAt on initial set", async () => {
    const before = new Date().toISOString();
    await backend.set("k", "v", "l");
    const after = new Date().toISOString();
    const entry = await backend.get("k");
    expect(entry).not.toBeNull();
    expect(entry!.createdAt >= before).toBe(true);
    expect(entry!.createdAt <= after).toBe(true);
    expect(entry!.updatedAt).toBe(entry!.createdAt);
  });

  it("preserves createdAt on subsequent set; refreshes updatedAt", async () => {
    let tick = 0;
    const clock = new InMemorySecretsBackend({
      now: () => `2026-04-22T10:00:0${tick++}.000Z`,
    });

    await clock.set("k", "v1", "label-1");
    await clock.set("k", "v2", "label-2");

    const entry = await clock.get("k");
    expect(entry!.createdAt).toBe("2026-04-22T10:00:00.000Z");
    expect(entry!.updatedAt).toBe("2026-04-22T10:00:01.000Z");
    expect(entry!.value).toBe("v2");
    expect(entry!.label).toBe("label-2");
  });

  it("overwrites the label on set, including to blank", async () => {
    await backend.set("k", "v", "original");
    await backend.set("k", "v", "");
    const entry = await backend.get("k");
    expect(entry!.label).toBe("");
  });

  // ── get — not-found ──────────────────────────────────────────────

  it("returns null for a name that was never set", async () => {
    expect(await backend.get("never_set")).toBeNull();
  });

  it("returns null after a delete", async () => {
    await backend.set("k", "v", "l");
    await backend.delete("k");
    expect(await backend.get("k")).toBeNull();
  });

  // ── list ─────────────────────────────────────────────────────────

  it("returns an empty array when no secrets are stored", async () => {
    expect(await backend.list()).toEqual([]);
  });

  it("lists secrets without their values", async () => {
    await backend.set("alpha", "av", "alpha-label");
    await backend.set("beta", "bv", "beta-label");

    const listed = await backend.list();
    expect(listed).toHaveLength(2);
    for (const entry of listed) {
      expect(entry).not.toHaveProperty("value");
      expect(entry.name).toBeDefined();
      expect(entry.label).toBeDefined();
      expect(entry.createdAt).toBeDefined();
      expect(entry.updatedAt).toBeDefined();
    }
  });

  it("sorts list output by name ascending", async () => {
    await backend.set("zulu", "v", "l");
    await backend.set("alpha", "v", "l");
    await backend.set("mike", "v", "l");

    const listed = await backend.list();
    expect(listed.map((e) => e.name)).toEqual(["alpha", "mike", "zulu"]);
  });

  // ── delete ───────────────────────────────────────────────────────

  it("returns true when deleting an existing secret", async () => {
    await backend.set("k", "v", "l");
    expect(await backend.delete("k")).toBe(true);
  });

  it("returns false when deleting a name that was never stored (idempotent)", async () => {
    expect(await backend.delete("never_set")).toBe(false);
  });

  it("delete is idempotent — second call returns false, no throw", async () => {
    await backend.set("k", "v", "l");
    expect(await backend.delete("k")).toBe(true);
    expect(await backend.delete("k")).toBe(false);
  });

  // ── isolation between entries ───────────────────────────────────

  it("stores multiple secrets independently", async () => {
    await backend.set("a", "av", "al");
    await backend.set("b", "bv", "bl");

    const aEntry = await backend.get("a");
    const bEntry = await backend.get("b");
    expect(aEntry!.value).toBe("av");
    expect(bEntry!.value).toBe("bv");

    await backend.delete("a");
    expect(await backend.get("a")).toBeNull();
    expect(await backend.get("b")).not.toBeNull();
  });
});
