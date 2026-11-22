import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

import { hashFiles, sha256Hex, HASH_PREFIX } from "../src/components/content-hash.js";
import { parseManifest } from "../src/components/manifest.js";
import { buildComponentZip, unpackComponentZip } from "../src/components/zip.js";

/**
 * The hub's conformance fixtures (copied from sycamore-hub's
 * tests/fixtures/components/conformance/). If these fail, Sycamore and the hub
 * disagree on the content hash, and every install would fail. Never change
 * expected.json to make them pass.
 */
const FIXTURE_DIR = join(import.meta.dirname, "fixtures/components/conformance");

interface ExpectedFixture {
  file: string;
  slug: string;
  zip_sha256: string;
  content_hash: string;
  files: { path: string; executable: boolean; sha256: string; size: number }[];
}

const expected = JSON.parse(readFileSync(join(FIXTURE_DIR, "expected.json"), "utf-8")) as {
  fixtures: ExpectedFixture[];
};

function hashFixture(fixture: ExpectedFixture): ReturnType<typeof hashFiles> {
  const zip = readFileSync(join(FIXTURE_DIR, fixture.file));
  const files = unpackComponentZip(zip, fixture.slug);
  const manifestFile = files.find((file) => file.path === "component.json");
  if (!manifestFile) throw new Error(`${fixture.file} has no component.json`);
  const manifest = parseManifest(manifestFile.data.toString("utf-8"));
  return hashFiles(files, new Set(manifest.executables));
}

describe("component content hash conformance with the hub", () => {
  for (const fixture of expected.fixtures) {
    it(`${fixture.file} has the hub's zip hash, content hash and per-file hashes`, () => {
      const zip = readFileSync(join(FIXTURE_DIR, fixture.file));
      expect(HASH_PREFIX + sha256Hex(zip)).toBe(fixture.zip_sha256);

      const result = hashFixture(fixture);
      expect(result.contentHash).toBe(fixture.content_hash);
      expect(result.files).toEqual(fixture.files);
    });
  }

  it("rebuilding a fixture with buildComponentZip keeps its content hash", () => {
    const fixture = expected.fixtures[0];
    const files = unpackComponentZip(readFileSync(join(FIXTURE_DIR, fixture.file)), fixture.slug);
    const rebuilt = unpackComponentZip(buildComponentZip(fixture.slug, files), fixture.slug);
    const manifestFile = rebuilt.find((file) => file.path === "component.json");
    const manifest = parseManifest(manifestFile?.data.toString("utf-8") ?? "");
    expect(hashFiles(rebuilt, new Set(manifest.executables)).contentHash).toBe(
      fixture.content_hash,
    );
  });

  it("refuses an entry outside the component's folder", () => {
    const zip = buildComponentZip("other-slug", [{ path: "run", data: Buffer.from("x") }]);
    expect(() => unpackComponentZip(zip, "conformance-plain")).toThrow(/outside/);
  });
});
