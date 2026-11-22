import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  attachFile,
  countLiveAttachments,
  listAttachmentsForTurns,
  prepareAttachmentStore,
  pruneExpiredAttachments,
  readAttachment,
  type AttachmentPaths,
  type AttachmentPolicy,
} from "../src/attachments/store.js";
import { createTestDb } from "./helpers/db.js";

const CONVERSATION = "conv-1";
const TURN = "turn-1";
const NOW = new Date("2026-10-20T10:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("the attachment store (M59)", () => {
  let db: Knex;
  let root: string;
  let pictures: string;
  let paths: AttachmentPaths;
  let policy: AttachmentPolicy;

  beforeEach(async () => {
    db = await createTestDb();
    root = mkdtempSync(join(tmpdir(), "sycamore-attachments-"));
    pictures = join(root, "Pictures");
    mkdirSync(pictures);
    const data = join(root, ".sycamore", "data");
    mkdirSync(data, { recursive: true });
    const store = await prepareAttachmentStore(data);
    paths = {
      store,
      protectedDirs: [join(root, ".sycamore"), data, join(root, ".ssh")],
    };
    policy = {
      maxBytes: 1024,
      extensions: ["png", "jpg", "jpeg", "csv", "md"],
      retentionDays: 7,
      maxPerConversation: 3,
    };
  });

  afterEach(async () => {
    await db.destroy();
    rmSync(root, { recursive: true, force: true });
  });

  function writePicture(name: string, bytes: Buffer = PNG_BYTES): string {
    const path = join(pictures, name);
    writeFileSync(path, bytes);
    return path;
  }

  async function attach(path: string, filename?: string, turnId: string = TURN, at: Date = NOW) {
    return attachFile(
      db,
      { conversationId: CONVERSATION, turnId, path, ...(filename && { filename }) },
      policy,
      paths,
      at,
    );
  }

  describe("attachFile", () => {
    it("copies the file into the conversation's folder and records it", async () => {
      const source = writePicture("robot.png");
      const outcome = await attach(source);

      expect(outcome.status).toBe("attached");
      if (outcome.status !== "attached") return;
      expect(outcome.attachment).toMatchObject({
        filename: "robot.png",
        mime: "image/png",
        size_bytes: PNG_BYTES.length,
        sha256: createHash("sha256").update(PNG_BYTES).digest("hex"),
        expires_at: new Date(NOW.getTime() + 7 * DAY_MS).toISOString(),
        expired: false,
      });
      expect(outcome.attachment.id).toMatch(/^att_/);

      const storedPath = join(paths.store, CONVERSATION, "robot.png");
      expect(readFileSync(storedPath)).toEqual(PNG_BYTES);
      expect(statSync(storedPath).mode & 0o777).toBe(0o600);
      const row = await db("attachments").where("id", outcome.attachment.id).first();
      expect(row).toMatchObject({ turn_id: TURN, original_path: source, stored_path: storedPath });
    });

    it("keeps serving what was offered after the original changes", async () => {
      const source = writePicture("robot.png");
      const outcome = await attach(source);
      writeFileSync(source, Buffer.from("something else entirely"));

      if (outcome.status !== "attached") throw new Error("not attached");
      const read = await readAttachment(db, CONVERSATION, outcome.attachment.id, NOW);
      expect(read.status).toBe("ok");
      if (read.status === "ok") expect(read.bytes).toEqual(PNG_BYTES);
    });

    it("never overwrites an earlier copy with the same name", async () => {
      await attach(writePicture("robot.png"));
      const second = await attach(writePicture("robot.png", Buffer.from("v2")));

      expect(second.status === "attached" && second.attachment.filename).toBe("robot (2).png");
      expect(readFileSync(join(paths.store, CONVERSATION, "robot.png"))).toEqual(PNG_BYTES);
    });

    it("uses the shown name when it keeps the same type", async () => {
      const outcome = await attach(writePicture("img_0001.jpg"), "Robot portrait.jpeg");
      expect(outcome.status === "attached" && outcome.attachment).toMatchObject({
        filename: "Robot portrait.jpeg",
        mime: "image/jpeg",
      });
    });

    it("refuses a shown name that changes the file's type", async () => {
      const page = join(pictures, "page.md");
      writeFileSync(page, "# not an image");
      const outcome = await attach(page, "page.png");
      expect(outcome).toMatchObject({ status: "refused", code: "filename_type_mismatch" });
    });

    it("refuses an extension that isn't allowed", async () => {
      const script = join(pictures, "run.sh");
      writeFileSync(script, "echo hi");
      const outcome = await attach(script);
      expect(outcome).toMatchObject({ status: "refused", code: "type_not_allowed" });
      if (outcome.status === "refused") expect(outcome.message).toMatch(/\.sh files/);
    });

    it("refuses a missing file, a directory and an empty file", async () => {
      expect(await attach(join(pictures, "nope.png"))).toMatchObject({ code: "not_found" });
      mkdirSync(join(pictures, "folder.png"));
      expect(await attach(join(pictures, "folder.png"))).toMatchObject({ code: "not_a_file" });
      expect(await attach(writePicture("empty.png", Buffer.alloc(0)))).toMatchObject({
        code: "empty_file",
      });
    });

    it("refuses a file over the size cap", async () => {
      const outcome = await attach(writePicture("big.png", Buffer.alloc(2048, 1)));
      expect(outcome).toMatchObject({ status: "refused", code: "too_big" });
    });

    it("refuses files in protected directories, and symlinks into them", async () => {
      const ssh = join(root, ".ssh");
      mkdirSync(ssh);
      const key = join(ssh, "id_ed25519.md");
      writeFileSync(key, "secret");
      expect(await attach(key)).toMatchObject({ code: "protected_path" });

      const link = join(pictures, "innocent.md");
      symlinkSync(key, link);
      expect(await attach(link)).toMatchObject({ code: "protected_path" });

      const copy = join(paths.store, "elsewhere.png");
      writeFileSync(copy, PNG_BYTES);
      expect(await attach(copy)).toMatchObject({ code: "protected_path" });
    });

    it("refuses once the conversation has its limit of live attachments", async () => {
      for (const name of ["a.png", "b.png", "c.png"]) {
        expect((await attach(writePicture(name))).status).toBe("attached");
      }
      expect(await attach(writePicture("d.png"))).toMatchObject({ code: "conversation_limit" });
      expect(await countLiveAttachments(db, CONVERSATION, NOW)).toBe(3);
    });

    it("refuses a conversation id that can't be a folder name", async () => {
      await expect(
        attachFile(
          db,
          { conversationId: "../escape", turnId: TURN, path: writePicture("robot.png") },
          policy,
          paths,
          NOW,
        ),
      ).rejects.toThrow(/folder name/);
    });
  });

  describe("readAttachment", () => {
    async function attachedId(): Promise<string> {
      const outcome = await attach(writePicture("robot.png"));
      if (outcome.status !== "attached") throw new Error("not attached");
      return outcome.attachment.id;
    }

    it("refuses an attachment from another conversation as if it didn't exist", async () => {
      const id = await attachedId();
      expect(await readAttachment(db, "conv-2", id, NOW)).toEqual({
        status: "refused",
        message: "That attachment wasn't found.",
      });
    });

    it("refuses an expired attachment", async () => {
      const id = await attachedId();
      const later = new Date(NOW.getTime() + 8 * DAY_MS);
      const read = await readAttachment(db, CONVERSATION, id, later);
      expect(read).toMatchObject({ status: "refused", message: expect.stringMatching(/expired/) });
    });

    it("refuses a copy that changed after it was attached", async () => {
      const id = await attachedId();
      writeFileSync(join(paths.store, CONVERSATION, "robot.png"), "tampered");
      const read = await readAttachment(db, CONVERSATION, id, NOW);
      expect(read).toMatchObject({ status: "refused", message: expect.stringMatching(/changed/) });
    });

    it("refuses a copy that has gone missing", async () => {
      const id = await attachedId();
      rmSync(join(paths.store, CONVERSATION, "robot.png"));
      const read = await readAttachment(db, CONVERSATION, id, NOW);
      expect(read).toMatchObject({
        status: "refused",
        message: expect.stringMatching(/no longer available/),
      });
    });
  });

  describe("listAttachmentsForTurns", () => {
    it("groups attachments by turn, oldest first", async () => {
      const second = new Date(NOW.getTime() + 1000);
      await attach(writePicture("b.png"), undefined, "turn-a", second);
      await attach(writePicture("a.png"), undefined, "turn-a");
      await attach(writePicture("c.png"), undefined, "turn-b");

      const byTurn = await listAttachmentsForTurns(db, ["turn-a", "turn-b", "turn-c"], NOW);
      expect(byTurn.get("turn-a")?.map((info) => info.filename)).toEqual(["a.png", "b.png"]);
      expect(byTurn.get("turn-b")?.map((info) => info.filename)).toEqual(["c.png"]);
      expect(byTurn.has("turn-c")).toBe(false);
    });
  });

  describe("pruneExpiredAttachments", () => {
    it("deletes expired copies, keeps the rows marked expired, and removes empty folders", async () => {
      const outcome = await attach(writePicture("robot.png"));
      if (outcome.status !== "attached") throw new Error("not attached");
      const later = new Date(NOW.getTime() + 7 * DAY_MS);

      const summary = await pruneExpiredAttachments(db, paths.store, later);

      expect(summary).toEqual({ removed: 1, missing: 0, emptyFoldersRemoved: 1 });
      expect(existsSync(join(paths.store, CONVERSATION))).toBe(false);
      const byTurn = await listAttachmentsForTurns(db, [TURN], later);
      expect(byTurn.get(TURN)?.[0]).toMatchObject({ filename: "robot.png", expired: true });
    });

    it("leaves copies that haven't expired", async () => {
      await attach(writePicture("robot.png"));
      const summary = await pruneExpiredAttachments(db, paths.store, NOW);
      expect(summary.removed).toBe(0);
      expect(existsSync(join(paths.store, CONVERSATION, "robot.png"))).toBe(true);
    });

    it("refuses to delete a recorded path outside the store", async () => {
      await db("attachments").insert({
        id: "att_bad",
        conversation_id: CONVERSATION,
        turn_id: TURN,
        original_path: "/etc/passwd",
        stored_path: "/etc/passwd",
        filename: "passwd.txt",
        mime: "text/plain",
        size_bytes: 1,
        sha256: "a".repeat(64),
        created_at: NOW.toISOString(),
        expires_at: NOW.toISOString(),
      });
      await expect(pruneExpiredAttachments(db, paths.store, NOW)).rejects.toThrow(
        /outside the store/,
      );
    });
  });
});
