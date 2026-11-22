import { describe, expect, it } from "vitest";

import { attachmentResults, type AttachmentCheckInputs } from "../src/doctor/checks/attachments.js";

const NOW = new Date("2026-10-20T10:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function inputs(overrides: Partial<AttachmentCheckInputs> = {}): AttachmentCheckInputs {
  return {
    isEnabled: true,
    retentionDays: 7,
    now: NOW,
    files: [],
    records: [],
    ...overrides,
  };
}

function daysAgo(days: number): number {
  return NOW.getTime() - days * DAY_MS;
}

function lines(results: ReturnType<typeof attachmentResults>): string[] {
  return results.map((result) => `${result.status}: ${result.message}`);
}

describe("doctor's attachment check (M59)", () => {
  it("is happy with recent copies that all have records", () => {
    const results = attachmentResults(
      inputs({
        files: [{ path: "/store/c/a.png", mtimeMs: daysAgo(2) }],
        records: [
          {
            id: "att_1",
            stored_path: "/store/c/a.png",
            expires_at: new Date(daysAgo(-5)).toISOString(),
            deleted_at: null,
          },
        ],
      }),
    );
    expect(lines(results)).toEqual(["ok: no stale attachments (1 copy in the store)"]);
  });

  it("warns when copies outlive the retention plus a day's grace, and gives the prune command", () => {
    const results = attachmentResults(
      inputs({
        files: [
          { path: "/store/c/old.png", mtimeMs: daysAgo(9) },
          { path: "/store/c/edge.png", mtimeMs: daysAgo(7.5) },
        ],
        records: undefined,
      }),
    );
    expect(results).toEqual([
      expect.objectContaining({
        status: "warn",
        message: "1 attached copy is more than 8 days old, so the daily prune isn't running",
        fix: expect.stringMatching(/^sycamore attachments prune/),
      }),
    ]);
  });

  it("warns about copies left in the store after attachments were switched off", () => {
    const results = attachmentResults(
      inputs({ isEnabled: false, files: [{ path: "/store/c/a.png", mtimeMs: daysAgo(1) }] }),
    );
    expect(lines(results)).toEqual([
      "warn: attachments are off, but 1 attached copy is still in the store, and the daemon only prunes them while attachments are on",
    ]);
  });

  it("is quiet when attachments are off and the store is empty", () => {
    expect(lines(attachmentResults(inputs({ isEnabled: false })))).toEqual([
      "ok: attachments are off and the store is empty",
    ]);
  });

  it("reports files with no record and records whose copy went early", () => {
    const results = attachmentResults(
      inputs({
        files: [{ path: "/store/c/stray.png", mtimeMs: daysAgo(1) }],
        records: [
          {
            id: "att_gone",
            stored_path: "/store/c/gone.png",
            expires_at: new Date(daysAgo(-3)).toISOString(),
            deleted_at: null,
          },
          {
            id: "att_pruned",
            stored_path: "/store/c/pruned.png",
            expires_at: new Date(daysAgo(1)).toISOString(),
            deleted_at: new Date(daysAgo(1)).toISOString(),
          },
        ],
      }),
    );
    expect(lines(results)).toEqual([
      "warn: 1 file in the attachment store with no record, which nothing will ever serve or prune: /store/c/stray.png",
      "warn: 1 attachment has lost its copy before it expired, so fetching it fails: att_gone",
    ]);
  });
});
