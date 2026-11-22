/**
 * `chat_attach` — attach a file to the reply the agent is writing (M59).
 *
 * The daemon copies the file into its attachment store, and the turn's
 * `response` lists it with its name, type and size. The person downloads it
 * from the chat; sycamore-web shows images inline. The bytes only travel
 * when a client asks for them.
 *
 * Registered only when `[attachments] enabled = true`, and always enabled
 * then: the section is the operator's opt-in. Refused outside a socket chat
 * turn, because programs, daydreams and the monologue have no one to
 * download the file.
 */

import type { Knex } from "knex";
import {
  attachFile,
  type AttachmentPaths,
  type AttachmentPolicy,
} from "../../attachments/store.js";
import { log } from "../../lib/log.js";
import { formatFileSize } from "../../uploads/size.js";
import { resolveToolPath } from "../path-resolve.js";
import type { Tool, ToolContext, ToolResult } from "../types.js";

export const CHAT_ATTACH_TOOL = "chat_attach";

export interface ChatAttachInput {
  path: string;
  filename?: string;
}

export interface ChatAttachToolDeps {
  db: Knex;
  policy: AttachmentPolicy;
  paths: AttachmentPaths;
  /** Clock, injectable for deterministic tests. */
  now?: () => Date;
}

function refuse(code: string, message: string): ToolResult<string> {
  return { success: false, content: "", error: { code, message } };
}

export function createChatAttachTool(deps: ChatAttachToolDeps): Tool<ChatAttachInput, string> {
  return {
    name: CHAT_ATTACH_TOOL,
    description:
      "Attach a file to your reply, so the person you're chatting with can download it: an " +
      "image you made, a spreadsheet, a zip. Images show in the chat. Call it once per file, " +
      "then say in your reply what you attached. Allowed types: " +
      `${deps.policy.extensions.join(", ")}; up to ${formatFileSize(deps.policy.maxBytes)}. ` +
      "Only works in a live chat. See the tool's safety block.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "The file to attach. Absolute, or relative to your home (~/ works).",
        },
        filename: {
          type: "string",
          description:
            "Optional name the person sees, with the same extension. Defaults to the file's own name.",
        },
      },
      required: ["path"],
    },
    category: "outbound",
    capability_tags: ["reads_filesystem"],
    required_scopes: ["chat"],
    available_in: ["conversation"],
    timeout_seconds: 30,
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

    async handler(input: ChatAttachInput, context: ToolContext): Promise<ToolResult<string>> {
      const rawPath = typeof input.path === "string" ? input.path.trim() : "";
      if (rawPath.length === 0) {
        return refuse("no_path", "Give the path of the file to attach.");
      }
      const hasFilename = typeof input.filename === "string" && input.filename.trim().length > 0;

      const conversationId = context.conversation?.id;
      const turnId = context.conversation?.turnId;
      const isLiveChat =
        context.isSocketChat === true && conversationId !== undefined && turnId !== undefined;
      if (!isLiveChat) {
        log.info("chat_attach: refused outside a live chat", { flow: context.flow });
        return refuse(
          "not_in_chat",
          "chat_attach only works in a live chat, where the person can download the file. " +
            "Nobody can download it here.",
        );
      }

      const now = (deps.now ?? (() => new Date()))();
      try {
        const outcome = await attachFile(
          deps.db,
          {
            conversationId,
            turnId,
            path: resolveToolPath(rawPath),
            ...(hasFilename && { filename: input.filename }),
          },
          deps.policy,
          deps.paths,
          now,
        );
        if (outcome.status === "refused") {
          return refuse(outcome.code, outcome.message);
        }

        const { attachment } = outcome;
        return {
          success: true,
          content:
            `Attached ${attachment.filename} (${attachment.mime}, ${formatFileSize(attachment.size_bytes)}). ` +
            "It's listed under your reply; mention it so the person knows it's there. " +
            "Don't paste its contents as well.",
        };
      } catch (err) {
        log.error("chat_attach: attaching failed", { conversationId, path: rawPath, error: err });
        const message = err instanceof Error ? err.message : String(err);
        return refuse("attach_failed", `The file couldn't be attached: ${message}`);
      }
    },
  };
}
