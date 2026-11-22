import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildContactBioBlock,
  buildPeerIdentityBlock,
  parseContactMetadata,
} from "../src/contacts/bio-loader.js";
import type { ContactRow } from "../src/contacts/queries.js";

function makeContact(overrides: Partial<ContactRow> = {}): ContactRow {
  return {
    id: "c-1",
    display_name: "Paul Faulkner",
    slug: "paul-faulkner",
    principal_id: "p-1",
    bio_path: "paul-faulkner.md",
    notes: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    metadata: "{}",
    ...overrides,
  };
}

describe("parseContactMetadata", () => {
  it("returns an empty object for empty JSON", () => {
    expect(parseContactMetadata("{}")).toEqual({});
  });

  it("extracts a well-formed dob", () => {
    expect(parseContactMetadata('{"dob":"1978-02-14"}')).toEqual({ dob: "1978-02-14" });
  });

  it("ignores a non-string dob", () => {
    expect(parseContactMetadata('{"dob":42}')).toEqual({});
  });

  it("returns empty for malformed JSON (operator-edited DB row)", () => {
    expect(parseContactMetadata("not-json")).toEqual({});
  });

  it("returns empty for non-object JSON", () => {
    expect(parseContactMetadata("null")).toEqual({});
    expect(parseContactMetadata('"string-only"')).toEqual({});
    expect(parseContactMetadata("[1,2,3]")).toEqual({});
  });

  it("ignores unknown fields silently", () => {
    expect(parseContactMetadata('{"dob":"1978-02-14","tags":["friend"]}')).toEqual({
      dob: "1978-02-14",
    });
  });

  it("extracts a well-formed headline + generated_at", () => {
    expect(
      parseContactMetadata(
        '{"headline":"Elliot Cooke — business partner","headline_generated_at":"2026-04-27T07:00:00.000Z"}',
      ),
    ).toEqual({
      headline: "Elliot Cooke — business partner",
      headline_generated_at: "2026-04-27T07:00:00.000Z",
    });
  });

  it("ignores a non-string headline", () => {
    expect(parseContactMetadata('{"headline":42}')).toEqual({});
  });

  it("ignores a non-string headline_generated_at", () => {
    expect(parseContactMetadata('{"headline":"x","headline_generated_at":12345}')).toEqual({
      headline: "x",
    });
  });

  it("extracts is_agent when set to true", () => {
    expect(parseContactMetadata('{"is_agent":true}')).toEqual({ is_agent: true });
  });

  it("extracts is_agent when set to false (explicit non-agent)", () => {
    expect(parseContactMetadata('{"is_agent":false}')).toEqual({ is_agent: false });
  });

  it("ignores a non-boolean is_agent", () => {
    expect(parseContactMetadata('{"is_agent":"yes"}')).toEqual({});
    expect(parseContactMetadata('{"is_agent":1}')).toEqual({});
  });
});

describe("buildContactBioBlock", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "sycamore-bio-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function writeBio(name: string, content: string): void {
    writeFileSync(join(rootDir, name), content);
  }

  // ── No bio, no DOB ────────────────────────────────────────────────

  it("returns null when there's no bio file and no DOB", async () => {
    const contact = makeContact({ bio_path: null });
    const result = await buildContactBioBlock(contact, rootDir, "en-GB");
    expect(result).toBeNull();
  });

  // ── Bio only ──────────────────────────────────────────────────────

  it("returns just the bio when DOB is absent", async () => {
    writeBio("paul-faulkner.md", "Paul is a software engineer.");
    const contact = makeContact();
    const result = await buildContactBioBlock(contact, rootDir, "en-GB");
    expect(result).toBe("Paul is a software engineer.");
  });

  // ── DOB only ──────────────────────────────────────────────────────

  it("returns just the age line when there's a DOB but no bio file", async () => {
    const contact = makeContact({
      bio_path: null,
      metadata: '{"dob":"1978-02-14"}',
    });
    const result = await buildContactBioBlock(
      contact,
      rootDir,
      "en-GB",
      new Date("2026-04-25T12:00:00Z"),
    );
    expect(result).toBe("Currently 48 years old (born 14 February 1978).");
  });

  // ── Bio + DOB combined ─────────────────────────────────────────

  it("appends the age line to the bio with a blank line separator", async () => {
    writeBio(
      "paul-faulkner.md",
      "Paul is a software engineer with experience in Linux, coding and project management.",
    );
    const contact = makeContact({ metadata: '{"dob":"1978-02-14"}' });
    const result = await buildContactBioBlock(
      contact,
      rootDir,
      "en-GB",
      new Date("2026-04-25T12:00:00Z"),
    );
    expect(result).toBe(
      "Paul is a software engineer with experience in Linux, coding and project management.\n\n" +
        "Currently 48 years old (born 14 February 1978).",
    );
  });

  // ── Locale-aware date formatting ──────────────────────────────────

  it("formats the date in en-GB locale (day-month-year)", async () => {
    const contact = makeContact({
      bio_path: null,
      metadata: '{"dob":"1978-02-14"}',
    });
    const result = await buildContactBioBlock(
      contact,
      rootDir,
      "en-GB",
      new Date("2026-04-25T12:00:00Z"),
    );
    expect(result).toContain("14 February 1978");
  });

  it("formats the date in en-US locale (month-day-year)", async () => {
    const contact = makeContact({
      bio_path: null,
      metadata: '{"dob":"1978-02-14"}',
    });
    const result = await buildContactBioBlock(
      contact,
      rootDir,
      "en-US",
      new Date("2026-04-25T12:00:00Z"),
    );
    expect(result).toContain("February 14, 1978");
  });

  // ── Graceful degradation on bad data ──────────────────────────────

  it("falls back to bio-only when DOB is malformed", async () => {
    writeBio("paul-faulkner.md", "Paul is a software engineer.");
    const contact = makeContact({ metadata: '{"dob":"not-a-date"}' });
    const result = await buildContactBioBlock(contact, rootDir, "en-GB");
    expect(result).toBe("Paul is a software engineer.");
  });

  it("falls back to bio-only when DOB is in the future", async () => {
    writeBio("paul-faulkner.md", "Paul is a software engineer.");
    const contact = makeContact({ metadata: '{"dob":"2099-01-01"}' });
    const result = await buildContactBioBlock(
      contact,
      rootDir,
      "en-GB",
      new Date("2026-04-25T12:00:00Z"),
    );
    expect(result).toBe("Paul is a software engineer.");
  });

  // ── Birthday-not-yet-this-year case ───────────────────────────

  it("decrements the age when the birthday hasn't happened yet this year", async () => {
    const contact = makeContact({
      bio_path: null,
      metadata: '{"dob":"1978-02-14"}',
    });
    const result = await buildContactBioBlock(
      contact,
      rootDir,
      "en-GB",
      new Date("2026-01-15T12:00:00Z"), // before the Feb 14 birthday
    );
    expect(result).toBe("Currently 47 years old (born 14 February 1978).");
  });
});

describe("buildPeerIdentityBlock", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "sycamore-peer-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function writeBio(name: string, content: string): void {
    writeFileSync(join(rootDir, name), content);
  }

  it("anchors the bio with the headline verbatim (no name duplication)", async () => {
    writeBio("sam-carter.md", "# Sam Carter\n\nCEO of Larkspur Analytics");
    const contact = makeContact({
      display_name: "Sam Carter",
      slug: "sam-carter",
      bio_path: "sam-carter.md",
      metadata: '{"headline":"Sam Carter — CEO of Larkspur Analytics"}',
    });

    const result = await buildPeerIdentityBlock(contact, rootDir, "en-GB");

    expect(result).toBe(
      "You are speaking with Sam Carter — CEO of Larkspur Analytics.\n\n" +
        "# Sam Carter\n\nCEO of Larkspur Analytics",
    );
  });

  it("falls back to the display name when no headline is set", async () => {
    writeBio("sam-carter.md", "CEO of Larkspur.");
    const contact = makeContact({
      display_name: "Sam Carter",
      bio_path: "sam-carter.md",
      metadata: "{}",
    });

    const result = await buildPeerIdentityBlock(contact, rootDir, "en-GB");

    expect(result).toBe("You are speaking with Sam Carter.\n\nCEO of Larkspur.");
  });

  it("returns just the anchor when there's no bio or DOB", async () => {
    const contact = makeContact({
      display_name: "Sam Carter",
      bio_path: null,
      metadata: '{"headline":"Sam Carter — CEO of Larkspur"}',
    });

    const result = await buildPeerIdentityBlock(contact, rootDir, "en-GB");

    expect(result).toBe("You are speaking with Sam Carter — CEO of Larkspur.");
  });

  it("falls back to the bare bio when the contact has no display name", async () => {
    writeBio("mystery.md", "An unnamed contact.");
    const contact = makeContact({
      display_name: "",
      bio_path: "mystery.md",
      metadata: "{}",
    });

    const result = await buildPeerIdentityBlock(contact, rootDir, "en-GB");

    expect(result).toBe("An unnamed contact.");
  });
});
