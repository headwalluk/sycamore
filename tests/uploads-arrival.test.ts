import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { prepareUploadDirs, receiveUpload, type UploadPolicy } from "../src/uploads/arrival.js";
import { cleanUploadFilename, numberedFilename } from "../src/uploads/filename.js";
import { assertScannerReady, scanFile } from "../src/uploads/scanner.js";
import { formatFileSize } from "../src/uploads/size.js";
import { createTestDb } from "./helpers/db.js";

/** A fake scanner: prints `output` and exits with `exitCode`, whatever it's given. */
function writeFakeScanner(dir: string, exitCode: number, output = ""): string {
  const path = join(dir, `fake-scanner-${exitCode}`);
  writeFileSync(path, `#!/bin/sh\necho "${output}"\nexit ${exitCode}\n`);
  chmodSync(path, 0o755);
  return path;
}

function encode(text: string): { data: string; sha256: string } {
  const bytes = Buffer.from(text);
  return {
    data: bytes.toString("base64"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

describe("cleanUploadFilename", () => {
  it("keeps an ordinary name as it is", () => {
    expect(cleanUploadFilename("Book1 (3).xlsx")).toBe("Book1 (3).xlsx");
  });

  it("uses only the last path segment", () => {
    expect(cleanUploadFilename("../../etc/passwd.txt")).toBe("passwd.txt");
    expect(cleanUploadFilename("C:\\Users\\sam\\report.pdf")).toBe("report.pdf");
  });

  it("strips leading dots so the file can't be hidden", () => {
    expect(cleanUploadFilename("..hidden.csv")).toBe("hidden.csv");
  });

  it("drops control characters and characters that would break the note", () => {
    expect(cleanUploadFilename('a\u0000b\u001b"<c>.txt')).toBe("abc.txt");
  });

  it("lower-cases the extension", () => {
    expect(cleanUploadFilename("Scan.JPG")).toBe("Scan.jpg");
  });

  it("falls back to a stem when nothing usable is left", () => {
    expect(cleanUploadFilename("....")).toBe("upload");
  });

  it("trims a long non-Latin name by bytes, so the filesystem accepts it", () => {
    const cleaned = cleanUploadFilename(`${"報告".repeat(80)}.pdf`);
    expect(Buffer.byteLength(cleaned, "utf8")).toBeLessThanOrEqual(200);
    expect(cleaned.endsWith(".pdf")).toBe(true);
    expect(cleaned).not.toContain("\uFFFD");
  });

  it("drops C1 controls and direction overrides", () => {
    expect(cleanUploadFilename("\u202Etxt.exe\u202C.pdf")).toBe("txt.exe.pdf");
    expect(cleanUploadFilename("a\u0085b.csv")).toBe("ab.csv");
  });

  it("trims a long name but keeps the extension", () => {
    const cleaned = cleanUploadFilename(`${"x".repeat(300)}.xlsx`, 20);
    expect(cleaned).toBe(`${"x".repeat(15)}.xlsx`);
  });
});

describe("numberedFilename", () => {
  it("numbers collisions from 2, before the extension", () => {
    expect(numberedFilename("Book1.xlsx", 1)).toBe("Book1.xlsx");
    expect(numberedFilename("Book1.xlsx", 2)).toBe("Book1 (2).xlsx");
    expect(numberedFilename("notes", 3)).toBe("notes (3)");
  });
});

describe("formatFileSize", () => {
  it("reads like an everyday size", () => {
    expect(formatFileSize(500)).toBe("500 bytes");
    expect(formatFileSize(48213)).toBe("47 KB");
    expect(formatFileSize(10 * 1024 * 1024)).toBe("10 MB");
    expect(formatFileSize(14.2 * 1024 * 1024)).toBe("14.2 MB");
  });
});

describe("the scanner wrapper", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sycamore-scanner-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads exit 0 as clean", async () => {
    const command = writeFakeScanner(dir, 0);
    expect(await scanFile("/any", { kind: "clamdscan", command })).toEqual({ result: "clean" });
  });

  it("reads exit 1 as infected, with the scanner's output", async () => {
    const command = writeFakeScanner(dir, 1, "/any: Eicar-Signature FOUND");
    const outcome = await scanFile("/any", { kind: "clamdscan", command });
    expect(outcome).toEqual({ result: "infected", detail: "/any: Eicar-Signature FOUND" });
  });

  it("reads any other exit code as an error", async () => {
    const command = writeFakeScanner(dir, 2, "can't connect to clamd");
    const outcome = await scanFile("/any", { kind: "clamscan", command });
    expect(outcome.result).toBe("error");
  });

  it("reads a scanner that can't be run as an error", async () => {
    const outcome = await scanFile("/any", { kind: "clamdscan", command: join(dir, "missing") });
    expect(outcome.result).toBe("error");
  });

  it("reads a scan that runs too long as an error", async () => {
    const command = join(dir, "slow-scanner");
    writeFileSync(command, "#!/bin/sh\nsleep 5\n");
    chmodSync(command, 0o755);
    const outcome = await scanFile("/any", { kind: "clamdscan", command }, 100);
    expect(outcome).toMatchObject({ result: "error" });
  });

  it("passes the startup check when the scanner answers", async () => {
    const command = writeFakeScanner(dir, 0);
    await expect(assertScannerReady({ kind: "clamdscan", command })).resolves.toBeUndefined();
  });

  it("fails the startup check, saying what to do, when the scanner is missing", async () => {
    await expect(
      assertScannerReady({ kind: "clamdscan", command: join(dir, "missing") }),
    ).rejects.toThrow(/scan = "off"/);
  });
});

describe("receiveUpload", () => {
  let db: Knex;
  let root: string;
  let downloads: string;
  let staging: string;
  let quarantine: string;
  let policy: UploadPolicy;

  beforeEach(async () => {
    db = await createTestDb();
    root = mkdtempSync(join(tmpdir(), "sycamore-uploads-"));
    downloads = join(root, "Downloads");
    ({ staging, quarantine } = await prepareUploadDirs(join(root, "data")));
    policy = {
      maxBytes: 1024,
      extensions: ["csv", "xlsx"],
      scanner: { kind: "clamdscan", command: writeFakeScanner(root, 0) },
      agentName: "Robin",
    };
  });

  afterEach(async () => {
    await db.destroy();
    rmSync(root, { recursive: true, force: true });
  });

  function incoming(filename: string, text: string): Parameters<typeof receiveUpload>[1] {
    return {
      conversationId: "conversation-1",
      contactId: "contact-sam",
      principalId: "principal-sam",
      filename,
      ...encode(text),
    };
  }

  it("saves a clean file in Downloads with mode 0600 and records it", async () => {
    const receipt = await receiveUpload(db, incoming("q3.csv", "a,b\n1,2\n"), policy, {
      staging,
      quarantine,
      downloads,
    });

    expect(receipt).toMatchObject({ status: "saved", filename: "q3.csv", sizeBytes: 8 });
    const savedPath = join(downloads, "q3.csv");
    expect(readFileSync(savedPath, "utf8")).toBe("a,b\n1,2\n");
    expect(statSync(savedPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(staging)).toEqual([]);

    const row = (await db("uploads").first()) as Record<string, unknown>;
    expect(row).toMatchObject({
      conversation_id: "conversation-1",
      contact_id: "contact-sam",
      original_filename: "q3.csv",
      saved_path: savedPath,
      scan_result: "clean",
    });
  });

  it("never overwrites: a second file with the same name gets (2)", async () => {
    const paths = { staging, quarantine, downloads };
    await receiveUpload(db, incoming("q3.csv", "first"), policy, paths);
    const second = await receiveUpload(db, incoming("q3.csv", "second"), policy, paths);

    expect(second).toMatchObject({ status: "saved", filename: "q3 (2).csv" });
    expect(readFileSync(join(downloads, "q3.csv"), "utf8")).toBe("first");
    expect(readFileSync(join(downloads, "q3 (2).csv"), "utf8")).toBe("second");
  });

  it("refuses a type that isn't on the list", async () => {
    const receipt = await receiveUpload(db, incoming("setup.exe", "MZ"), policy, {
      staging,
      quarantine,
      downloads,
    });
    expect(receipt).toEqual({ status: "refused", message: "Robin doesn't accept .exe files." });
  });

  it("refuses a file over the cap, saying how big it was", async () => {
    const receipt = await receiveUpload(db, incoming("big.csv", "x".repeat(2048)), policy, {
      staging,
      quarantine,
      downloads,
    });
    expect(receipt).toEqual({
      status: "refused",
      message: "That file is 2 KB; Robin accepts up to 1 KB.",
    });
  });

  it("refuses a file whose checksum doesn't match", async () => {
    const upload = { ...incoming("q3.csv", "a,b"), sha256: "0".repeat(64) };
    const receipt = await receiveUpload(db, upload, policy, { staging, quarantine, downloads });
    expect(receipt).toMatchObject({ status: "refused", message: expect.stringMatching(/intact/) });
  });

  it("refuses data that isn't base64", async () => {
    const upload = { ...incoming("q3.csv", "a,b"), data: "not base64!" };
    const receipt = await receiveUpload(db, upload, policy, { staging, quarantine, downloads });
    expect(receipt.status).toBe("refused");
  });

  it("quarantines an infected file, saves nothing and records it", async () => {
    policy.scanner = { kind: "clamdscan", command: writeFakeScanner(root, 1, "FOUND") };
    const receipt = await receiveUpload(db, incoming("q3.csv", "X5O!P%@AP"), policy, {
      staging,
      quarantine,
      downloads,
    });

    expect(receipt).toEqual({
      status: "refused",
      message: "That file failed a virus scan and was not saved.",
    });
    const quarantined = readdirSync(quarantine);
    expect(quarantined).toHaveLength(1);
    expect(statSync(join(quarantine, quarantined[0])).mode & 0o777).toBe(0o600);
    expect(readdirSync(staging)).toEqual([]);
    const row = (await db("uploads").first()) as Record<string, unknown>;
    expect(row).toMatchObject({ scan_result: "infected", saved_path: null });
  });

  it("refuses the file when the scanner fails, and keeps nothing", async () => {
    policy.scanner = { kind: "clamdscan", command: writeFakeScanner(root, 2) };
    const receipt = await receiveUpload(db, incoming("q3.csv", "a,b"), policy, {
      staging,
      quarantine,
      downloads,
    });

    expect(receipt).toMatchObject({ status: "refused", message: expect.stringMatching(/scanner/) });
    expect(readdirSync(staging)).toEqual([]);
    expect(readdirSync(quarantine)).toEqual([]);
  });

  it("saves a long non-Latin name and quarantines one too", async () => {
    const longName = `${"報告".repeat(80)}.csv`;
    const saved = await receiveUpload(db, incoming(longName, "a,b"), policy, {
      staging,
      quarantine,
      downloads,
    });
    expect(saved.status).toBe("saved");

    policy.scanner = { kind: "clamdscan", command: writeFakeScanner(root, 1, "FOUND") };
    const infected = await receiveUpload(db, incoming(longName, "X5O"), policy, {
      staging,
      quarantine,
      downloads,
    });
    expect(infected).toMatchObject({ status: "refused", message: expect.stringMatching(/virus/) });
    expect(readdirSync(quarantine)).toHaveLength(1);
  });

  it("removes the placed file and staging when recording fails", async () => {
    await db.schema.dropTable("uploads");
    await expect(
      receiveUpload(db, incoming("q3.csv", "a,b"), policy, { staging, quarantine, downloads }),
    ).rejects.toThrow();
    expect(readdirSync(staging)).toEqual([]);
    expect(readdirSync(downloads)).toEqual([]);
  });

  it("saves without scanning when scanning is off, and says so in the record", async () => {
    policy.scanner = undefined;
    const receipt = await receiveUpload(db, incoming("q3.csv", "a,b"), policy, {
      staging,
      quarantine,
      downloads,
    });
    expect(receipt).toMatchObject({ status: "saved", scanResult: "unscanned" });
  });
});

describe("prepareUploadDirs", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sycamore-upload-dirs-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("creates private directories and empties staging", async () => {
    const first = await prepareUploadDirs(root);
    writeFileSync(join(first.staging, "left-over"), "x");

    const second = await prepareUploadDirs(root);

    expect(readdirSync(second.staging)).toEqual([]);
    expect(statSync(second.staging).mode & 0o777).toBe(0o700);
    expect(statSync(second.quarantine).mode & 0o777).toBe(0o700);
  });
});
