/**
 * file_write tool tests.
 *
 * Covers the happy path (append + overwrite, with and without create),
 * the task-iteration sandbox (rejects writes that escape the workspace,
 * directly or via symlink), the conversation-flow escape hatch, and the
 * accuracy of the reported byte count.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileWriteTool } from "../src/tools/file-write/tool.js";
import type { ToolContext } from "../src/tools/types.js";

function chatCtx(): ToolContext {
  return { env: "development", flow: "conversation" };
}

function taskCtx(workspacePath: string): ToolContext {
  return {
    env: "development",
    flow: "task_iteration",
    task: { id: "t1", iterationId: "i1", workspacePath },
  };
}

describe("file_write tool — happy path", () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "sycamore-file-write-"));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("creates the file and appends to it on first call (default mode)", async () => {
    const result = await fileWriteTool.handler(
      { path: "out.txt", content: "hello\n" },
      taskCtx(workspace),
    );

    expect(result.success).toBe(true);
    expect(result.content.created).toBe(true);
    expect(result.content.mode).toBe("append");
    expect(result.content.bytes_written).toBe(6);
    expect(await readFile(join(workspace, "out.txt"), "utf-8")).toBe("hello\n");
  });

  it("appends to an existing file rather than overwriting", async () => {
    await writeFile(join(workspace, "out.txt"), "first\n");

    const result = await fileWriteTool.handler(
      { path: "out.txt", content: "second\n" },
      taskCtx(workspace),
    );

    expect(result.success).toBe(true);
    expect(result.content.created).toBe(false);
    expect(await readFile(join(workspace, "out.txt"), "utf-8")).toBe("first\nsecond\n");
  });

  it("overwrite mode replaces existing content", async () => {
    await writeFile(join(workspace, "out.txt"), "old\n");

    const result = await fileWriteTool.handler(
      { path: "out.txt", content: "new\n", mode: "overwrite" },
      taskCtx(workspace),
    );

    expect(result.success).toBe(true);
    expect(await readFile(join(workspace, "out.txt"), "utf-8")).toBe("new\n");
  });

  it("create=false rejects when the file is missing", async () => {
    const result = await fileWriteTool.handler(
      { path: "missing.txt", content: "x", create: false },
      taskCtx(workspace),
    );

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("NOT_FOUND");
  });

  it("creates parent directories as needed", async () => {
    const result = await fileWriteTool.handler(
      { path: "nested/deeper/out.txt", content: "ok" },
      taskCtx(workspace),
    );

    expect(result.success).toBe(true);
    expect(await readFile(join(workspace, "nested/deeper/out.txt"), "utf-8")).toBe("ok");
  });

  it("reports byte_written using UTF-8 byte length, not code-point count", async () => {
    // "café" — 4 code points, 5 bytes in UTF-8 (é is two bytes).
    const result = await fileWriteTool.handler(
      { path: "utf8.txt", content: "café", mode: "overwrite" },
      taskCtx(workspace),
    );

    expect(result.success).toBe(true);
    expect(result.content.bytes_written).toBe(5);
  });
});

describe("file_write tool — task-iteration sandboxing", () => {
  let workspace: string;
  let outside: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "sycamore-file-write-ws-"));
    outside = await mkdtemp(join(tmpdir(), "sycamore-file-write-out-"));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it("rejects an absolute path outside the workspace", async () => {
    const result = await fileWriteTool.handler(
      { path: join(outside, "evil.txt"), content: "no" },
      taskCtx(workspace),
    );

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("OUTSIDE_WORKSPACE");
  });

  it("rejects a relative path that climbs out via ..", async () => {
    const result = await fileWriteTool.handler(
      { path: "../escapee.txt", content: "no" },
      taskCtx(workspace),
    );

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("OUTSIDE_WORKSPACE");
  });

  it("rejects a path whose parent is a symlink pointing outside the workspace", async () => {
    // Create workspace/sneaky -> outside/   Then try to write workspace/sneaky/x.txt.
    await symlink(outside, join(workspace, "sneaky"));

    const result = await fileWriteTool.handler(
      { path: "sneaky/x.txt", content: "no" },
      taskCtx(workspace),
    );

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("SYMLINK_ESCAPE");
  });

  it("rejects when ToolContext.task is missing the workspacePath", async () => {
    const ctx: ToolContext = {
      env: "development",
      flow: "task_iteration",
      // no task field at all
    };
    const result = await fileWriteTool.handler({ path: "x.txt", content: "y" }, ctx);

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("NO_WORKSPACE");
  });
});

describe("file_write tool — flow gating", () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "sycamore-file-write-flow-"));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("conversation flow may write outside any workspace", async () => {
    // Conversation flow is unrestricted by the tool — OS is the boundary.
    const result = await fileWriteTool.handler(
      { path: join(workspace, "anywhere.txt"), content: "ok" },
      chatCtx(),
    );

    expect(result.success).toBe(true);
    expect(await readFile(join(workspace, "anywhere.txt"), "utf-8")).toBe("ok");
  });

  it("handler flow is rejected outright", async () => {
    const ctx: ToolContext = { env: "development", flow: "handler" };
    const result = await fileWriteTool.handler(
      { path: join(workspace, "nope.txt"), content: "x" },
      ctx,
    );

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("FLOW_NOT_PERMITTED");
  });
});

describe("file_write tool — payload limits", () => {
  it("rejects payloads larger than 5 MB", async () => {
    const huge = "x".repeat(5 * 1024 * 1024 + 1);
    const result = await fileWriteTool.handler({ path: "big.txt", content: huge }, chatCtx());

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("PAYLOAD_TOO_LARGE");
  });
});
