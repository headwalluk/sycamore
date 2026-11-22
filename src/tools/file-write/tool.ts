/**
 * file_write tool — write or append a file as UTF-8.
 *
 * Two modes: `append` (default, the common task case) and `overwrite`.
 * Creates the file if missing when `create: true` (default).
 *
 * Sandboxing model:
 *   - Task iterations (`flow === "task_iteration"`) may only write inside
 *     their own workspace. The path is resolved against the task's
 *     `workspacePath` if relative; absolute paths must already sit under
 *     it. Symlink escapes are rejected via realpath validation on the
 *     parent directory.
 *   - Conversation flow (`flow === "conversation"`) is unrestricted by
 *     this tool — the OS is the security boundary, same as `shell_exec`
 *     and `file_read`. The operator chats as themselves and can write
 *     wherever the system user can.
 *   - Handler flow (`flow === "handler"`) is intentionally rejected for
 *     v1 — handlers shouldn't need to write arbitrary files. Revisit if
 *     a real use case appears.
 */

import { mkdir, writeFile, appendFile, stat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { log } from "../../lib/log.js";
import { resolveToolPath } from "../path-resolve.js";
import type { Tool, ToolContext, ToolResult } from "../types.js";

// ── Constants ────────────────────────────────────────────────────

/** Hard ceiling on a single write payload (5 MB). Prevents runaway tool calls. */
const MAX_WRITE_BYTES = 5 * 1024 * 1024;

// ── Types ────────────────────────────────────────────────────────

export type FileWriteMode = "append" | "overwrite";

export interface FileWriteInput {
  /** Path to the file. Absolute, relative (from task workspace or home), or ~/prefixed. */
  path: string;
  /** Content to write. UTF-8. */
  content: string;
  /** "append" (default) adds to an existing file or creates it; "overwrite" replaces. */
  mode?: FileWriteMode;
  /** If false, fails when the file doesn't already exist. Default true. */
  create?: boolean;
}

export interface FileWriteOutput {
  path: string;
  bytes_written: number;
  mode: FileWriteMode;
  /** True if the file did not exist before this write. */
  created: boolean;
}

// ── Path resolution + sandboxing ─────────────────────────────────

interface ResolvedTarget {
  /** Absolute path the write will land on. */
  path: string;
  /** Absolute path of the parent directory (may not exist yet). */
  parent: string;
}

function resolveTarget(input: string, ctx: ToolContext): ResolvedTarget {
  // Inside a task iteration, a relative path is interpreted against the
  // task's workspace — that's the natural "current directory" for task
  // work. Outside a task (chat / handler), fall back to the standard
  // home-relative resolution that other filesystem tools use.
  if (ctx.flow === "task_iteration" && ctx.task?.workspacePath && !isAbsolute(input)) {
    if (input.startsWith("~/") || input === "~") {
      const expanded = resolveToolPath(input);
      return { path: expanded, parent: dirname(expanded) };
    }
    const abs = resolve(ctx.task.workspacePath, input);
    return { path: abs, parent: dirname(abs) };
  }
  const abs = resolveToolPath(input);
  return { path: abs, parent: dirname(abs) };
}

/** True if `child` is the same path as `parent` or sits beneath it. */
function isWithin(parent: string, child: string): boolean {
  const parentNorm = parent.endsWith(sep) ? parent : parent + sep;
  return child === parent || child.startsWith(parentNorm);
}

/**
 * Validate that the resolved write target is permitted under this
 * dispatch's sandboxing rules. Returns null on success, an error code
 * + message on rejection.
 */
async function validateSandbox(
  target: ResolvedTarget,
  ctx: ToolContext,
): Promise<{ code: string; message: string } | null> {
  if (ctx.flow === "handler") {
    return {
      code: "FLOW_NOT_PERMITTED",
      message: "file_write is not available to handler flows",
    };
  }

  if (ctx.flow !== "task_iteration") {
    // Conversation flow — OS is the boundary. No further checks.
    return null;
  }

  const workspace = ctx.task?.workspacePath;
  if (!workspace) {
    return {
      code: "NO_WORKSPACE",
      message: "task iteration is missing workspacePath in ToolContext.task",
    };
  }

  // The naive path must already sit inside the workspace.
  if (!isWithin(workspace, target.path)) {
    return {
      code: "OUTSIDE_WORKSPACE",
      message: `Path ${target.path} is outside the task workspace (${workspace})`,
    };
  }

  // Symlink escape check: realpath the deepest existing ancestor and
  // confirm it still sits inside the workspace. We can't realpath the
  // file itself because it may not exist yet.
  let probe = target.parent;
  while (probe.length > 1) {
    try {
      const real = await realpath(probe);
      if (!isWithin(workspace, real)) {
        return {
          code: "SYMLINK_ESCAPE",
          message: `Resolved real path ${real} escapes the task workspace (${workspace})`,
        };
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        probe = dirname(probe);
        continue;
      }
      return {
        code: "RESOLVE_ERROR",
        message: `Could not resolve parent directory: ${(err as Error).message}`,
      };
    }
  }

  return null;
}

// ── Tool ─────────────────────────────────────────────────────────

export const fileWriteTool: Tool<FileWriteInput, FileWriteOutput> = {
  name: "file_write",
  description:
    "Write or append a UTF-8 file. Default mode is 'append', which adds to an existing " +
    "file or creates it. Inside a task iteration, relative paths are resolved against " +
    "the task workspace and writes outside the workspace are rejected.",

  input_schema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "File path. Absolute, ~/prefixed, or relative. In a task iteration relative paths " +
          "resolve against the task workspace; in chat they resolve against the home directory.",
      },
      content: {
        type: "string",
        description: "UTF-8 content to write.",
      },
      mode: {
        type: "string",
        enum: ["append", "overwrite"],
        description: "'append' (default) or 'overwrite'.",
      },
      create: {
        type: "boolean",
        description: "Create the file if it doesn't exist. Default true.",
      },
    },
    required: ["path", "content"],
  },

  category: "system",
  capability_tags: ["writes_filesystem"],
  required_scopes: ["chat"],
  available_in: ["conversation", "task_iteration"],
  timeout_seconds: 10,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: false,

  toCanonicalSchema() {
    return {
      name: this.name,
      description: this.description,
      input_schema: this.input_schema,
    };
  },

  async handler(input: FileWriteInput, ctx: ToolContext): Promise<ToolResult<FileWriteOutput>> {
    const mode: FileWriteMode = input.mode ?? "append";
    const create = input.create ?? true;

    const target = resolveTarget(input.path, ctx);
    const fail = (code: string, message: string): ToolResult<FileWriteOutput> => ({
      success: false,
      content: { path: target.path, bytes_written: 0, mode, created: false },
      error: { code, message },
    });

    // Payload size guard.
    const byteLength = Buffer.byteLength(input.content, "utf-8");
    if (byteLength > MAX_WRITE_BYTES) {
      return fail(
        "PAYLOAD_TOO_LARGE",
        `Write payload is ${byteLength} bytes; max is ${MAX_WRITE_BYTES}`,
      );
    }

    const sandboxError = await validateSandbox(target, ctx);
    if (sandboxError) {
      return fail(sandboxError.code, sandboxError.message);
    }

    // Existence check (before we write, so we can report `created`
    // correctly and honour create=false).
    let existed = true;
    try {
      const st = await stat(target.path);
      if (!st.isFile()) {
        return fail("NOT_A_FILE", `Path exists but is not a regular file: ${target.path}`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        return fail("STAT_ERROR", `Could not stat target: ${(err as Error).message}`);
      }
      existed = false;
    }

    if (!existed && !create) {
      return fail("NOT_FOUND", `File does not exist and create=false: ${target.path}`);
    }

    // Create parent dirs as needed (only when the file doesn't exist).
    if (!existed) {
      try {
        await mkdir(target.parent, { recursive: true });
      } catch (err) {
        return fail(
          "MKDIR_FAILED",
          `Could not create parent directory ${target.parent}: ${(err as Error).message}`,
        );
      }
    }

    try {
      if (mode === "append") {
        await appendFile(target.path, input.content, "utf-8");
      } else {
        await writeFile(target.path, input.content, "utf-8");
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EACCES") {
        return fail("PERMISSION_DENIED", `Permission denied: ${target.path}`);
      }
      return fail("WRITE_ERROR", `Failed to write file: ${(err as Error).message}`);
    }

    log.debug("file_write", {
      path: target.path,
      mode,
      bytes: byteLength,
      created: !existed,
    });

    return {
      success: true,
      content: {
        path: target.path,
        bytes_written: byteLength,
        mode,
        created: !existed,
      },
    };
  },
};
