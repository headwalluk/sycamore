/**
 * Chat socket server.
 *
 * Unix domain socket listener that provides interactive chat. The CLI
 * connects, sends JSON messages, and receives responses. Each connection
 * is a persistent session — the socket stays open for the REPL lifetime.
 *
 * Dispatch is synchronous: create turn, call
 * provider, return response. No trigger queue involvement — human chat
 * is inherently synchronous.
 *
 * Auth: SO_PEERCRED (M11.2). On connect the kernel-reported peer uid
 * is resolved to a principal via the address book (`posix_login` →
 * contact → principal). In production an unresolvable peer is rejected;
 * in development/test the connection falls back to the dev principal.
 * See `authenticateAndWelcome`.
 */

import { createServer, type Server, type Socket } from "node:net";
import {
  existsSync,
  unlinkSync,
  chmodSync,
  chownSync,
  statSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import type { Knex } from "knex";
import { config } from "../config/index.js";
import { resolveLocale } from "../locale/index.js";
import { placeholderConversationTitle } from "../locale/placeholders.js";
import { log } from "../lib/log.js";
import type { DirectoryHintInputs } from "../lib/directory-hints.js";
import type { MemoryStrategy } from "../memory/types.js";
import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import { getProvider } from "../providers/base.js";
import type { CanonicalRequest, CanonicalResponse, CanonicalToolDef } from "../providers/types.js";
import { buildChatRequest } from "../chat/request-builder.js";
import { buildAddressBookRosterBlock } from "../contacts/roster.js";
import { dispatchWithToolLoop, type DispatchProgressEvent } from "../chat/dispatch.js";
import { renderTriggerAsUserMessage, type HumanTrigger } from "../chat/triggers.js";
import { applyChatAttach } from "../chat/attach-images.js";
import {
  createConversation,
  createInflightTurn,
  completeTurn,
  failTurn,
  findMostRecentConversationByOrigin,
  CONVERSATION_ORIGIN,
} from "../chat/turn-manager.js";
import { runPostTurnMaintenance } from "../chat/post-turn.js";
import {
  closeConversation,
  CLOSE_MEMORY_MODE,
  type CloseMemoryMode,
} from "../chat/conversation-close.js";
import {
  finalizeConversation,
  hasUnconsolidatedTurns,
  type ConsolidationConfig,
} from "../memory/consolidation-executor.js";
import { lookupTargetModalities, type ModelCatalogue } from "../providers/catalogue.js";
import { DEFAULT_SWEEP_CONFIG, type CompressionSweepConfig } from "../chat/compression-sweep.js";
import {
  generateAndApplyTitle,
  applyManualTitle,
  type AutoTitleConfig,
} from "../chat/auto-title.js";
import { estimateConversationTokens } from "../memory/token-estimator.js";
import { runDream, type DreamSafetyDeps } from "../memory/dream-executor.js";
import { dispatchIntent, type DispatchContext } from "../chat/commands/dispatcher.js";
import { helpCommandsFor } from "../chat/commands/allow-list.js";
import type { ToolRegistry } from "../tools/registry.js";
import type {
  AttachmentFetchMessage,
  ClientMessage,
  LocaleSource,
  ServerMessage,
  UploadMessage,
} from "./types.js";
import { CHAT_PROTOCOL_VERSION } from "./types.js";
import { resolveGroupGid } from "./group.js";
import { parseClientMessage } from "./parse-message.js";
import { claimSocketPath } from "./claim.js";
import { ConversationGate, ConversationBusyError } from "../chat/conversation-gate.js";
import { WorkTracker } from "../lib/work-tracker.js";
import peercred from "peercred";
import { resolvePeerToPrincipal } from "../contacts/peer-resolve.js";
import { findContactByPrincipal } from "../contacts/queries.js";
import { loadDisplayHistory, listConversationsForContact } from "./conversation-history.js";
import { SocketFormsHandler, type SocketForms } from "./forms-handler.js";
import { FORM_OPEN_TOOL } from "../tools/form-open/tool.js";
import { buildPeerIdentityBlock } from "../contacts/bio-loader.js";
import type { AgentProfile } from "../profile/index.js";
import { isMonologueConversation, MONOLOGUE_READ_ONLY_MESSAGE } from "../monologue/conversation.js";
import { receiveUpload, type UploadPaths, type UploadPolicy } from "../uploads/arrival.js";
import { buildWaitingFileNote } from "../uploads/note.js";
import { listAttachmentsForTurns, readAttachment } from "../attachments/store.js";

/** The admission and backpressure limits, as numbers (tests pass smaller ones). */
export type SocketAdmissionLimits = { [K in keyof typeof SOCKET_ADMISSION_LIMITS]: number };

export interface ChatSocketDeps {
  db: Knex;
  /** Test seam: smaller admission and backpressure limits. Production uses the defaults. */
  admissionLimits?: Partial<SocketAdmissionLimits>;
  /**
   * One turn at a time per conversation, shared with the scheduler so a
   * queued event can't run alongside a chat turn. Omitted in tests that
   * don't involve the scheduler; the server then makes its own.
   */
  conversationGate?: ConversationGate;
  /**
   * Post-turn upkeep started after a reply, shared with the trigger
   * runner so shutdown waits for it before closing the database. Omitted
   * in tests; the server then makes its own.
   */
  backgroundWork?: WorkTracker;
  /**
   * `[chat] operators`: POSIX logins allowed operator-only commands (the
   * dream). Omitted or empty: nobody over the socket.
   */
  operatorLogins?: readonly string[];
  memoryStrategy: MemoryStrategy;
  aliases: AliasMap;
  /** Read live per request so tools registered after startup (e.g. MCP) are visible. */
  getEnabledTools: () => CanonicalToolDef[];
  toolRegistry: ToolRegistry;
  defaultMaxTokens: number;
  principalId: string;
  capturesDir: string;
  shortTermDir: string;
  longTermDir: string;
  coreMemoryPath: string;
  addressBookDir: string;
  /**
   * Path for the dream mutex lockfile. Threaded through to
   * `runDream(...)` so a manual `/dream` from chat and a periodic
   * timer-driven dream can't race each other on `core.md` / bio
   * writes. Optional for tests that don't need the gate.
   */
  dreamLockfilePath?: string;
  /** Vault and operator files for the dream's change sweep (M56). Absent in tests. */
  dreamSafety?: DreamSafetyDeps;
  strategyName: string;
  /**
   * Max tool-use rounds one interactive chat turn may take before the tool
   * loop is force-terminated. From `[chat].max_tool_rounds`; falls back to
   * `DEFAULT_MAX_TOOL_ROUNDS` when the operator hasn't set it.
   */
  maxToolRounds: number;
  /**
   * Whether the conversation switcher (`/switch`) includes program iteration
   * threads. From `[chat].show_program_conversations`; defaults to `false`
   * (hidden) so the human switcher isn't buried under ephemeral `(program)`
   * conversations.
   */
  showProgramConversations: boolean;
  /**
   * Whether the switcher lists the agent's inner monologue conversations
   * (M50), read-only. From `[chat].show_monologue_conversations`; defaults to
   * `false`. Whatever it's set to, nothing can be sent into a monologue.
   */
  showMonologueConversations: boolean;
  consolidationConfig: ConsolidationConfig;
  compressionSweepConfig?: CompressionSweepConfig;
  autoTitleConfig: AutoTitleConfig;
  /**
   * Catalogue handle used by the post-turn maintenance chain to
   * resolve context-relative consolidation thresholds per conversation
   * (M28.6). Optional — absent callers fall back to the config's
   * absolute `thresholdTokens`.
   */
  catalogue?: ModelCatalogue;
  /**
   * Optional activity tracker (M39). When set, each chat turn is marked
   * in-flight so idle/working + per-turn signals reach the configured
   * consumers (hook / MQTT). Absent → no signals.
   */
  activityTracker?: import("../activity/tracker.js").ActivityTracker;
  /**
   * Pre-resolved fallback locale for dispatches where the conversation
   * hasn't set a per-row locale. Walked up from agent.locale → host OS
   * → hard fallback at startup. Injected into `ToolContext.locale`
   * after per-conversation lookup.
   */
  defaultLocale: string;
  /**
   * Raw rungs of the locale chain above the per-row level, kept so
   * `/info` can report *which* rung the effective locale came from
   * (operator config vs host OS vs hard fallback).
   */
  globalLocale: string | undefined;
  hostLocale: string | undefined;
  /**
   * Absolute path to the operator's helpers root (`[directories].helpers`).
   * Threaded into `buildChatRequest` so the "Available helpers" system
   * block is injected alongside the always-on authoring guide (M31.1).
   * Optional — when absent, only the authoring guide is injected.
   */
  helpersRoot?: string;
  /**
   * Conventional locations on this host (Projects, Documents, …).
   * Threaded into `buildChatRequest` so the directory-hint system
   * block is injected alongside the helpers blocks. See
   * `src/lib/directory-hints.ts`.
   */
  directoryHints?: DirectoryHintInputs;
  /**
   * Allowlist of path prefixes accepted by chat-driven image
   * auto-attach (M33.8c). Populated from
   * `config.gateways.chat.inbound_media_paths`. Empty array / undefined
   * disables the feature entirely — image paths in inbound text become
   * plain text. See `src/chat/attach-images.ts`.
   */
  inboundMediaPaths?: string[];
  /**
   * The agent's profile (M48), loaded once at startup from `[profile]`.
   * Sent as `welcome.agent` to every principal; its avatar bytes answer
   * `avatar` requests. See `src/profile/`.
   */
  agentProfile: AgentProfile;
  /**
   * Inbound files (M55). Set only when `[uploads] enabled`; absent, every
   * `upload` is refused and `welcome` doesn't list the capability.
   */
  uploads?: SocketUploads;
  /**
   * Outbound files (M59). True when `[attachments] enabled`: responses and
   * history list attachments, and `attachment_fetch` is answered. False or
   * absent, every fetch is refused.
   */
  isAttachmentsEnabled?: boolean;
  /**
   * Input forms. Set only when `[forms] enabled`; absent, `client_hello` is
   * accepted but `form_request` and `form_submit` are refused, and no turn
   * can open a form.
   */
  forms?: SocketForms;
}

export interface SocketUploads {
  policy: UploadPolicy;
  paths: UploadPaths;
  /** The waiting-file note's window: `[uploads] reminder_hours` / `reminder_max_messages`. */
  reminderHours: number;
  reminderMaxMessages: number;
}

/**
 * Framing limits. The protocol is newline-delimited JSON, and a line is
 * buffered until its newline arrives, so a line has to have a ceiling or
 * one client could fill the daemon's memory. With uploads on, the ceiling
 * is raised to fit the largest allowed file in base64 plus room for the
 * rest of the message.
 */
const LINE_LIMITS = {
  /** Without uploads: far above any chat message (the web relay caps those at 1 MiB). */
  DEFAULT_MAX_CHARS: 4 * 1024 * 1024,
  /**
   * With uploads: room for the JSON around the base64 and a long `message`.
   * The web caps a message at 1 MiB of UTF-8, and JSON escaping can make that
   * up to six times longer (a control character becomes `\u00XX`).
   */
  UPLOAD_OVERHEAD_CHARS: 8 * 1024 * 1024,
} as const;

/**
 * Chat turns per conversation. One runs at a time (ConversationGate); a
 * few more may wait behind it, enough for a quick follow-up or a second
 * client, but not an unbounded pile from a client sending in a loop.
 */
const CHAT_LIMITS = {
  MAX_WAITING_TURNS_PER_CONVERSATION: 4,
  /** At shutdown, how long a client gets to close after `end()` before it's destroyed. */
  SHUTDOWN_CLOSE_MS: 1000,
} as const;

/**
 * Admission and backpressure on the socket. Each frame starts a handler,
 * and some run for minutes (a chat turn), so without a budget one client in
 * a loop could make the daemon hold an unbounded pile of work. And a client
 * that stops reading would let replies queue in memory without end.
 *
 * Over the handler budget, a frame is answered at once with an error rather
 * than queued, so the connection stays responsive. Outbound, a backlog over
 * the soft limit is allowed to drain (an attachment can be ~86 MiB of base64
 * in one frame); one that stays over it for the stall time, or passes the
 * hard limit, means a client that isn't reading, and it's closed.
 */
export const SOCKET_ADMISSION_LIMITS = {
  MAX_HANDLERS_PER_CONNECTION: 32,
  MAX_HANDLERS_TOTAL: 256,
  OUTBOUND_SOFT_LIMIT_BYTES: 16 * 1024 * 1024,
  OUTBOUND_HARD_LIMIT_BYTES: 256 * 1024 * 1024,
  OUTBOUND_STALL_MS: 30_000,
} as const;

/** Only a small frame is parsed to label a refusal; an upload line can be megabytes. */
const REFUSAL_PARSE_MAX_CHARS = 64 * 1024;

/**
 * The `attachment_id` of a refused `attachment_fetch`, so a client with
 * several fetches in flight can tell which one to retry (errors answering a
 * fetch carry it, per the protocol). Undefined for anything else.
 */
function refusedAttachmentId(line: string): string | undefined {
  if (line.length > REFUSAL_PARSE_MAX_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    // Not JSON: the handler would have said so; the refusal goes out unlabelled.
    log.debug("chat socket: refused frame isn't JSON, so the refusal has no attachment_id", {
      error: err,
    });
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const message = parsed as { type?: unknown; attachment_id?: unknown };
  const isFetch = message.type === "attachment_fetch" && typeof message.attachment_id === "string";
  return isFetch ? (message.attachment_id as string) : undefined;
}

const BUSY_CONNECTION_MESSAGE =
  "Too many requests are still running on this connection. Wait for some replies, then try again.";
const BUSY_DAEMON_MESSAGE = "The agent is handling too many requests right now. Try again shortly.";
const FORMS_OFF_MESSAGE = "This agent doesn't take forms.";

const DREAM_OPERATOR_ONLY_MESSAGE =
  "Dreaming is operator-only: it runs memory consolidation for the whole agent. " +
  "The operator's login must be in [chat] operators, or run `sycamore memory dream`.";

const BASE64_GROUP_CHARS = 4;
const BASE64_GROUP_BYTES = 3;

/** The longest line this daemon accepts. Exported for tests. */
export function maxLineChars(uploads: SocketUploads | undefined): number {
  if (uploads === undefined) return LINE_LIMITS.DEFAULT_MAX_CHARS;
  const base64Chars = Math.ceil(uploads.policy.maxBytes / BASE64_GROUP_BYTES) * BASE64_GROUP_CHARS;
  return Math.max(LINE_LIMITS.DEFAULT_MAX_CHARS, base64Chars + LINE_LIMITS.UPLOAD_OVERHEAD_CHARS);
}

/**
 * Clip sizes for `progress` messages. Display-only text for the client,
 * never sent to a model, so plain character counts are the right unit.
 */
const PROGRESS_LIMITS = {
  ASSISTANT_TEXT_MAX_CHARS: 2000,
  TOOL_INPUT_SUMMARY_MAX_CHARS: 200,
} as const;

const CLIP_MARKER = "…";

/**
 * Client messages that only read a conversation. The inner monologue (M50)
 * accepts these when it's visible; every other message naming a monologue is
 * refused, so no human can write into it.
 */
const MONOLOGUE_READABLE_MESSAGE_TYPES: ReadonlySet<ClientMessage["type"]> = new Set([
  "history",
  "info",
  "show_model",
]);

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + CLIP_MARKER;
}

/**
 * One-line preview of a tool's input for a `progress` message: the
 * input as compact JSON, clipped. Enough to tell `shell_exec` running
 * `git status` from one running `npm test`, without shipping a whole
 * `file_write` body to the client.
 */
function summariseToolInput(input: unknown): string {
  const json = JSON.stringify(input) ?? "";
  return clipText(json, PROGRESS_LIMITS.TOOL_INPUT_SUMMARY_MAX_CHARS);
}

/** Per-connection state. */
interface ConnectionState {
  /** Resolved principal ID for this connection. Null until auth completes. */
  principalId: string | null;
  /** The peer's POSIX login, when it could be resolved. Gates operator-only commands. */
  login: string | null;
  captureEnabled: boolean;
}

export class ChatSocketServer {
  private server: Server | null = null;
  private readonly socketPath: string;
  private readonly socketGroup: string | undefined;
  private readonly deps: ChatSocketDeps;
  private readonly conversationGate: ConversationGate;
  private readonly backgroundWork: WorkTracker;
  /** Message handlers still running, so `stop()` can wait for them. */
  private readonly runningHandlers = new WorkTracker("chat socket messages");
  /** Set by `stop()`: lines that arrive after it are refused. */
  private isStopping = false;
  private readonly connections = new Map<Socket, ConnectionState>();
  /** Handlers running per connection, and across the daemon (SOCKET_ADMISSION_LIMITS). */
  private readonly handlersBySocket = new Map<Socket, number>();
  private handlersTotal = 0;
  /** A timer per connection whose outbound backlog is over the soft limit. */
  private readonly stallTimers = new Map<Socket, NodeJS.Timeout>();
  private readonly limits: SocketAdmissionLimits;
  /** Input forms; undefined when `[forms]` is off. */
  private readonly forms: SocketFormsHandler | undefined;

  constructor(socketPath: string, deps: ChatSocketDeps, socketGroup?: string) {
    this.socketPath = socketPath;
    this.socketGroup = socketGroup;
    this.deps = deps;
    this.conversationGate = deps.conversationGate ?? new ConversationGate();
    this.backgroundWork = deps.backgroundWork ?? new WorkTracker("post-turn upkeep");
    this.limits = { ...SOCKET_ADMISSION_LIMITS, ...deps.admissionLimits };
    this.forms =
      deps.forms === undefined
        ? undefined
        : new SocketFormsHandler({
            db: deps.db,
            forms: deps.forms,
            agentName: deps.agentProfile.agent.display_name ?? deps.agentProfile.agent.name,
            send: (socket, message) => this.send(socket, message),
            conversationTitle: (conversationId) => this.getConversationTitle(conversationId),
            contactIdFor: async (principalId) =>
              (await findContactByPrincipal(deps.db, principalId))?.id ?? null,
            runResultTurn: (socket, principalId, conversationId, text, formNote) =>
              this.handleChat(socket, principalId, text, conversationId, false, formNote),
          });
  }

  /**
   * Start listening on the Unix socket.
   */
  async start(): Promise<void> {
    // Remove a stale socket from a previous crash, refusing a live one.
    await claimSocketPath(this.socketPath);
    this.forms?.start();

    this.server = createServer((socket) => {
      this.handleConnection(socket);
    });

    return new Promise((resolve, reject) => {
      this.server!.on("error", reject);
      this.server!.listen(this.socketPath, () => {
        // Mode `0660` — owner + group read/write, no access for others.
        chmodSync(this.socketPath, 0o660);

        // Group ownership. Under the production `/var/sycamore/` directory
        // the socket already inherits the `sycamore` group via the
        // directory's setgid bit, so no chown is needed. When the operator
        // points `socket_path` somewhere without that inheritance (e.g.
        // `/tmp/sycamore.sock`), the socket lands in the agent user's
        // *primary* group and no other account can connect — so
        // `[chat].socket_group` names a shared group to chown it to here.
        //
        // A failure here (unknown group, or the daemon not being a member
        // of it → EPERM) is logged loudly but NOT fatal: the chat socket is
        // an optional surface, and taking the whole daemon down — programs,
        // housekeeping, MCP — over a misconfigured convenience socket is the
        // wrong trade. We leave the socket in its default group; clients in
        // that group simply can't connect until the operator fixes it.
        if (this.socketGroup) {
          try {
            const gid = resolveGroupGid(this.socketGroup);
            const ownerUid = statSync(this.socketPath).uid;
            chownSync(this.socketPath, ownerUid, gid);
            log.info("chat socket group set", {
              path: this.socketPath,
              group: this.socketGroup,
              gid,
            });
          } catch (err) {
            log.warn(
              "chat socket group could not be applied; leaving socket in its default group",
              {
                path: this.socketPath,
                group: this.socketGroup,
                hint: "the daemon must own the socket and be a member of [chat].socket_group",
                error: err,
              },
            );
          }
        }

        log.info("chat socket listening", { path: this.socketPath });
        resolve();
      });
    });
  }

  /**
   * Stop the socket server and clean up the socket file.
   */
  async stop(graceMs: number = 0): Promise<void> {
    this.forms?.stop();
    const server = this.server;
    if (!server) return;

    // Stop taking work: no new connections, and lines on open ones are
    // refused. Then let running handlers (chat turns) finish within the
    // grace period before the connections, and later the database, close.
    this.isStopping = true;
    const isClosed = new Promise<void>((resolve) => {
      server.close(() => {
        if (existsSync(this.socketPath)) {
          unlinkSync(this.socketPath);
        }
        log.info("chat socket closed");
        resolve();
      });
    });

    await this.runningHandlers.drain(graceMs);

    // server.close() only stops accepting new connections; its callback
    // waits until every open one has ended. A long-lived client (the TUI,
    // sycamore-web) would hold shutdown open until systemd SIGKILLs the
    // daemon, skipping the rest of the orderly shutdown. So end them here.
    const openCount = this.connections.size;
    if (openCount > 0) {
      log.info("chat socket: closing open connections for shutdown", { count: openCount });
    }
    // end() flushes what's queued (a reply the drain just finished) before
    // closing; destroy() is the fallback for a client that doesn't close
    // its side.
    for (const socket of this.connections.keys()) {
      socket.end();
      setTimeout(() => socket.destroy(), CHAT_LIMITS.SHUTDOWN_CLOSE_MS).unref();
    }
    server.unref();
    await isClosed;
  }

  /**
   * Get the principal ID for a connection. Returns null if not yet
   * authenticated (connection should not process messages).
   */
  private getPrincipalId(socket: Socket): string | null {
    return this.connections.get(socket)?.principalId ?? null;
  }

  /**
   * Handle a new client connection.
   * Resolves peer credentials → contact → principal before sending welcome.
   */
  private handleConnection(socket: Socket): void {
    log.debug("chat socket: client connected");

    this.connections.set(socket, { principalId: null, login: null, captureEnabled: false });
    let buffer = "";
    // Set after an over-long line, until that line's newline arrives: the
    // rest of it is dropped rather than parsed as a message of its own.
    let isDiscardingLine = false;
    const lineLimit = maxLineChars(this.deps.uploads);

    // Decode as UTF-8 on the socket, so a character split across two
    // chunks arrives whole.
    socket.setEncoding("utf8");

    // Resolve peer credentials and authenticate.
    void this.authenticateAndWelcome(socket);

    socket.on("data", (chunk: string) => {
      // Only a chunk with a newline can complete a line. Checking the chunk,
      // not the whole buffer, keeps a multi-megabyte upload line linear to
      // read instead of rescanning everything received so far each time.
      const hasNewline = chunk.includes("\n");
      buffer += chunk;

      // Process complete messages (newline-delimited).
      let newlineIdx: number;
      while (hasNewline && (newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);

        if (isDiscardingLine) {
          isDiscardingLine = false;
          continue;
        }
        if (line.length === 0) continue;
        if (line.length > lineLimit) {
          this.refuseLongLine(socket, line.length, lineLimit);
          continue;
        }

        if (this.isStopping) {
          this.send(socket, { type: "error", message: "The agent is shutting down." });
          continue;
        }
        if (!this.admitHandler(socket, line)) continue;
        void this.runningHandlers.track(
          this.handleMessage(socket, line)
            .catch((err: unknown) => {
              // The handlers catch their own failures; anything reaching here
              // is a bug. Contain it to this message so the daemon survives.
              log.error("chat socket: message handler failed", err);
              this.send(socket, { type: "error", message: "Internal error handling that message" });
            })
            .finally(() => this.releaseHandler(socket)),
        );
      }

      const isOverLimit = buffer.length > lineLimit;
      if (isOverLimit && !isDiscardingLine) {
        this.refuseLongLine(socket, buffer.length, lineLimit);
        isDiscardingLine = true;
      }
      if (isDiscardingLine) buffer = "";
    });

    socket.on("end", () => {
      this.connections.delete(socket);
      log.debug("chat socket: client disconnected");
    });

    socket.on("close", () => {
      this.clearStallTimer(socket);
      this.forms?.forget(socket);
    });

    socket.on("error", (err) => {
      this.connections.delete(socket);
      log.debug("chat socket: client error", { error: err.message });
    });
  }

  /**
   * Take a handler slot for a new frame, or refuse the frame with an error
   * when this connection or the daemon is at its budget.
   */
  private admitHandler(socket: Socket, line: string): boolean {
    const running = this.handlersBySocket.get(socket) ?? 0;
    const isConnectionBusy = running >= this.limits.MAX_HANDLERS_PER_CONNECTION;
    const isDaemonBusy = this.handlersTotal >= this.limits.MAX_HANDLERS_TOTAL;
    if (isConnectionBusy || isDaemonBusy) {
      log.warn("chat socket: refused a message, too many handlers running", {
        onConnection: running,
        total: this.handlersTotal,
      });
      const attachmentId = refusedAttachmentId(line);
      this.send(socket, {
        type: "error",
        message: isConnectionBusy ? BUSY_CONNECTION_MESSAGE : BUSY_DAEMON_MESSAGE,
        ...(attachmentId !== undefined && { attachment_id: attachmentId }),
      });
      return false;
    }
    this.handlersBySocket.set(socket, running + 1);
    this.handlersTotal += 1;
    return true;
  }

  private releaseHandler(socket: Socket): void {
    const running = this.handlersBySocket.get(socket) ?? 0;
    if (running <= 1) {
      this.handlersBySocket.delete(socket);
    } else {
      this.handlersBySocket.set(socket, running - 1);
    }
    this.handlersTotal = Math.max(0, this.handlersTotal - 1);
  }

  /**
   * After a write, watch a backlog over the soft limit: if it hasn't drained
   * by the stall time, the client isn't reading and is closed.
   */
  private watchOutboundBacklog(socket: Socket): void {
    const isOverSoftLimit = socket.writableLength > this.limits.OUTBOUND_SOFT_LIMIT_BYTES;
    if (!isOverSoftLimit || this.stallTimers.has(socket)) return;

    const timer = setTimeout(() => {
      this.stallTimers.delete(socket);
      const isStillOver = socket.writableLength > this.limits.OUTBOUND_SOFT_LIMIT_BYTES;
      if (isStillOver) this.closeSlowClient(socket, "it stopped reading");
    }, this.limits.OUTBOUND_STALL_MS);
    timer.unref();
    this.stallTimers.set(socket, timer);
    socket.once("drain", () => this.clearStallTimer(socket));
  }

  private clearStallTimer(socket: Socket): void {
    const timer = this.stallTimers.get(socket);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.stallTimers.delete(socket);
  }

  private closeSlowClient(socket: Socket, reason: string): void {
    log.warn(`chat socket: closing a client because ${reason}`, {
      backlogBytes: socket.writableLength,
    });
    this.clearStallTimer(socket);
    this.connections.delete(socket);
    socket.destroy();
  }

  /**
   * Refuse a line over the framing limit. The client is told; the line is
   * dropped and the connection stays open.
   */
  private refuseLongLine(socket: Socket, lengthSoFar: number, lineLimit: number): void {
    log.warn("chat socket: dropped a message over the line limit", {
      lengthSoFar,
      lineLimit,
    });
    this.send(socket, { type: "error", message: "That message is too large to send." });
  }

  /**
   * Authenticate a connection via SO_PEERCRED and send welcome.
   * Falls back to the dev principal in development mode if peer
   * resolution fails.
   */
  private async authenticateAndWelcome(socket: Socket): Promise<void> {
    try {
      const cred = peercred.fromSock(socket);
      log.debug("chat socket: peer credentials", { pid: cred.pid, uid: cred.uid, gid: cred.gid });

      const resolution = await resolvePeerToPrincipal(this.deps.db, cred.uid);

      if (resolution.ok) {
        const state = this.connections.get(socket);
        if (state) {
          state.principalId = resolution.result.principalId;
          state.login = resolution.result.username;
        }

        log.info("chat socket: authenticated", {
          username: resolution.result.username,
          contact: resolution.result.contactName,
          principalId: resolution.result.principalId,
        });

        await this.sendWelcome(socket, resolution.result.principalId);
        return;
      }

      // Peer resolution failed — check if we can fall back to dev principal.
      const failure = resolution.failure;

      if (config.env === "development" || config.env === "test") {
        // Dev fallback: use the hardcoded dev principal.
        const reason =
          failure.reason === "uid_not_resolved"
            ? `UID ${failure.uid} not resolved`
            : failure.reason === "no_contact"
              ? `no contact for ${failure.username}`
              : `contact "${failure.contactName}" has no linked principal`;

        log.warn("chat socket: peer auth failed, using dev principal fallback", { reason });

        const state = this.connections.get(socket);
        if (state) {
          state.principalId = this.deps.principalId;
          state.login = failure.reason === "uid_not_resolved" ? null : failure.username;
        }
        await this.sendWelcome(socket, this.deps.principalId);
        return;
      }

      // Production: reject the connection.
      const msg =
        failure.reason === "uid_not_resolved"
          ? "Connection rejected: unable to identify your user account."
          : failure.reason === "no_contact"
            ? `Connection rejected: no address book entry with posix_login "${failure.username}" (gateway-allowed).`
            : `Connection rejected: contact "${failure.contactName}" is not linked to a principal.`;

      log.warn("chat socket: connection rejected", { failure });
      this.send(socket, { type: "error", message: msg });
      socket.end();
    } catch (err) {
      log.error("chat socket: auth failed", err);

      if (config.env === "development" || config.env === "test") {
        log.warn("chat socket: peercred failed, using dev principal fallback");
        const state = this.connections.get(socket);
        if (state) state.principalId = this.deps.principalId;
        await this.sendWelcome(socket, this.deps.principalId);
      } else {
        this.send(socket, { type: "error", message: "Authentication failed." });
        socket.end();
      }
    }
  }

  /**
   * Send a welcome message with the principal's active conversation.
   */
  private async sendWelcome(socket: Socket, principalId: string): Promise<void> {
    try {
      const principal = await this.deps.db("principals").where("id", principalId).first();

      // Resume only socket-origin conversations. Without the origin
      // filter, a fresh session would welcome the operator into their
      // most-recent program or event conversation —
      // neither is what the TUI or sycamore-web should resume. See
      // M27.D5 and CONVERSATION_ORIGIN.
      const conversation = await findMostRecentConversationByOrigin(this.deps.db, principalId, [
        CONVERSATION_ORIGIN.socket,
      ]);
      const localeInfo = this.resolveLocaleInfo((conversation?.locale as string | null) ?? null);

      this.send(socket, {
        type: "welcome",
        protocol_version: CHAT_PROTOCOL_VERSION,
        principal: (principal?.display_name as string) ?? "Unknown",
        principal_id: principalId,
        conversation_id: (conversation?.id as string) ?? null,
        conversation_title: (conversation?.title as string) ?? null,
        locale: localeInfo.locale,
        locale_source: localeInfo.source,
        agent: this.deps.agentProfile.agent,
      });
    } catch (err) {
      log.error("chat socket: failed to send welcome", err);
      this.send(socket, { type: "error", message: "Failed to load session" });
    }
  }

  /**
   * Parse and dispatch a single client message.
   */
  private async handleMessage(socket: Socket, raw: string): Promise<void> {
    const principalId = this.getPrincipalId(socket);
    if (!principalId) {
      this.send(socket, { type: "error", message: "Not authenticated" });
      return;
    }
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      log.warn("chat socket: refused a malformed message", { principalId, error: parsed.error });
      this.send(socket, { type: "error", message: parsed.error });
      return;
    }
    const msg: ClientMessage = parsed.message;

    // Ownership gate for every client-supplied conversation id. Handlers
    // below trust `msg.conversation_id` once it's past this point.
    const requestedConversationId = "conversation_id" in msg ? msg.conversation_id : undefined;
    if (requestedConversationId) {
      // A client fetching several attachments at once needs to know which
      // one a refusal answers, so both gates below carry the id (M59).
      const attachmentId =
        msg.type === "attachment_fetch" && typeof msg.attachment_id === "string"
          ? msg.attachment_id
          : undefined;
      const access = await this.conversationAccess(principalId, requestedConversationId);
      if (access === "none") {
        log.warn("chat socket: refused conversation not owned by caller", {
          principalId,
          conversationId: requestedConversationId,
          type: msg.type,
        });
        this.send(socket, {
          type: "error",
          message: "Conversation not found",
          ...(attachmentId !== undefined && { attachment_id: attachmentId }),
        });
        return;
      }
      const isReadOnlyRequest = MONOLOGUE_READABLE_MESSAGE_TYPES.has(msg.type);
      if (access === "monologue" && !isReadOnlyRequest) {
        log.warn("chat socket: refused a write into the inner monologue", {
          principalId,
          conversationId: requestedConversationId,
          type: msg.type,
        });
        this.send(socket, {
          type: "error",
          message: MONOLOGUE_READ_ONLY_MESSAGE,
          ...(attachmentId !== undefined && { attachment_id: attachmentId }),
        });
        return;
      }
    }

    switch (msg.type) {
      case "ping":
        this.send(socket, { type: "pong" });
        break;

      case "new":
        await this.handleNewConversation(socket, principalId, msg.conversation_id);
        break;

      case "park":
        await this.handlePark(socket, principalId, msg.conversation_id);
        break;

      case "finalize":
        await this.handleFinalize(socket, msg.conversation_id, msg.memory);
        break;

      case "chat":
        await this.handleChat(
          socket,
          principalId,
          msg.message,
          msg.conversation_id,
          msg.progress === true,
        );
        break;

      case "capture":
        this.handleCapture(socket, msg.action);
        break;

      case "info":
        await this.handleInfo(socket, principalId, msg.conversation_id);
        break;

      case "models":
        await this.handleModels(socket, principalId);
        break;

      case "set_model":
        await this.handleSetModel(socket, principalId, msg.model, msg.conversation_id);
        break;

      case "show_model":
        await this.handleShowModel(socket, principalId, msg.conversation_id);
        break;

      case "dream":
        await this.handleDream(socket);
        break;

      case "rename":
        await this.handleRename(socket, msg.conversation_id, msg.title);
        break;

      case "history":
        await this.handleHistory(
          socket,
          principalId,
          msg.conversation_id,
          msg.before_sequence,
          msg.limit,
        );
        break;

      case "conversations":
        await this.handleConversations(socket, principalId, msg.limit, msg.before_updated_at);
        break;

      case "avatar":
        this.handleAvatar(socket);
        break;

      case "upload":
        await this.handleUpload(socket, principalId, msg);
        break;

      case "attachment_fetch":
        await this.handleAttachmentFetch(socket, msg);
        break;

      case "client_hello":
        if (this.forms === undefined) {
          this.send(socket, { type: "client_hello_ack", capabilities: [] });
        } else {
          await this.forms.hello(socket, principalId, msg);
        }
        break;

      case "form_request":
        if (this.forms === undefined) {
          this.send(socket, {
            type: "error",
            message: FORMS_OFF_MESSAGE,
            ...(msg.request_id !== undefined && { request_id: msg.request_id }),
          });
        } else {
          await this.forms.handleRequest(socket, principalId, msg);
        }
        break;

      case "form_submit":
        if (this.forms === undefined) {
          this.send(socket, { type: "error", message: FORMS_OFF_MESSAGE, request_id: msg.form_id });
        } else {
          await this.forms.handleSubmit(socket, principalId, msg);
        }
        break;

      default:
        this.send(socket, { type: "error", message: `Unknown message type` });
    }
  }

  /**
   * Create a new conversation and reply at once. The conversation being left
   * (the one named, or the most recent socket one) is folded into short-term
   * memory in the background, after any turn running in it, so the new
   * conversation's memory soon includes it. It stays open: closing is `finalize`.
   */
  private async handleNewConversation(
    socket: Socket,
    principalId: string,
    leavingId?: string,
  ): Promise<void> {
    try {
      const recent = leavingId
        ? undefined
        : await findMostRecentConversationByOrigin(this.deps.db, principalId, [
            CONVERSATION_ORIGIN.socket,
          ]);
      const previousId = leavingId ?? (recent?.id as string | undefined) ?? null;

      const conversationId = await createConversation(this.deps.db, {
        principalId,
        title: placeholderConversationTitle(this.deps.defaultLocale),
        modelAlias: "default",
        origin: CONVERSATION_ORIGIN.socket,
      });

      // A fresh row has no locale of its own, so this is the inherited default.
      const localeInfo = this.resolveLocaleInfo(null);
      this.send(socket, {
        type: "new_conversation",
        conversation_id: conversationId,
        locale: localeInfo.locale,
        locale_source: localeInfo.source,
      });

      if (previousId) {
        void this.foldInBackground(socket, previousId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error("chat socket: failed to create conversation", { error: msg });
      this.send(socket, { type: "error", message: "Failed to create conversation" });
    }
  }

  /**
   * Fold a conversation's live tail into short-term memory, after any turn
   * running in it. Never throws: a failure is logged, the conversation is left
   * as it was, and the nightly dream folds it later.
   */
  private async foldInBackground(socket: Socket, conversationId: string): Promise<void> {
    try {
      const hasTail = await hasUnconsolidatedTurns(
        this.deps.db,
        this.deps.strategyName,
        conversationId,
      );
      if (hasTail) {
        this.send(socket, { type: "finalizing", conversation_id: conversationId });
        await this.conversationGate.run(conversationId, () =>
          finalizeConversation(
            {
              db: this.deps.db,
              aliases: this.deps.aliases,
              shortTermDir: this.deps.shortTermDir,
              strategyName: this.deps.strategyName,
            },
            this.deps.consolidationConfig,
            conversationId,
          ),
        );
      }
    } catch (error) {
      log.warn("chat socket: folding the previous conversation failed; the dream will retry", {
        conversationId,
        error,
      });
    }
  }

  /**
   * Park a conversation: drain its live tail into short-term memory
   * and leave it open. Routes through the shared dispatcher, which
   * owns the drain-but-don't-close semantics.
   *
   * The client's own conversation id wins. That matters now that
   * clients have a switcher — after switching into an older thread,
   * "most recent by updated_at" is not the thread the operator is
   * looking at. The fallback only applies when the client didn't say.
   */
  private async handlePark(
    socket: Socket,
    principalId: string,
    conversationId?: string,
  ): Promise<void> {
    let convId = conversationId ?? null;
    if (!convId) {
      const recent = await findMostRecentConversationByOrigin(this.deps.db, principalId, [
        CONVERSATION_ORIGIN.socket,
      ]);
      convId = (recent?.id as string | undefined) ?? null;
    }

    const ctx = this.buildDispatchContext(socket, principalId, convId);
    const park = (): ReturnType<typeof dispatchIntent> =>
      dispatchIntent(
        { kind: "park" },
        {
          ...ctx,
          // The drain is a multi-second LLM call — tell the client so it
          // can render progress rather than appearing to hang. Same
          // message `/new` uses; the client already knows it.
          onFinalizing: (id) => this.send(socket, { type: "finalizing", conversation_id: id }),
        },
      );
    // Parking drains the conversation into memory and marks it parked, so
    // it waits for a turn still running in it, like finalize does. With no
    // conversation there's nothing to wait for; the dispatcher says so.
    const result = convId === null ? await park() : await this.conversationGate.run(convId, park);

    if (result.kind !== "park") {
      this.send(socket, {
        type: "error",
        message: result.kind === "error" ? result.message : "park dispatch failed",
      });
      return;
    }

    this.send(socket, {
      type: "conversation_parked",
      conversation_id: result.conversation_id,
      conversation_title: result.conversation_title,
      parked: result.parked,
      turns_parked: result.turns_parked,
    });
  }

  /**
   * Close a named conversation, folding its tail into memory or
   * discarding it. The ownership gate in `handleMessage` has already
   * vetted a non-empty id; the checks here cover what the gate skips
   * (a missing or empty id) and the `memory` value.
   */
  private async handleFinalize(
    socket: Socket,
    conversationId: unknown,
    memory: unknown,
  ): Promise<void> {
    const hasConversationId = typeof conversationId === "string" && conversationId.length > 0;
    if (!hasConversationId) {
      this.send(socket, { type: "error", message: "finalize needs a conversation_id" });
      return;
    }

    const isKnownMode = memory === undefined || isCloseMemoryMode(memory);
    if (!isKnownMode) {
      this.send(socket, {
        type: "error",
        message: `finalize: memory must be "${CLOSE_MEMORY_MODE.fold}" or "${CLOSE_MEMORY_MODE.discard}"`,
      });
      return;
    }
    const memoryMode: CloseMemoryMode = memory ?? CLOSE_MEMORY_MODE.fold;

    try {
      const result = await this.conversationGate.run(conversationId, () =>
        closeConversation(
          {
            db: this.deps.db,
            aliases: this.deps.aliases,
            shortTermDir: this.deps.shortTermDir,
            strategyName: this.deps.strategyName,
          },
          this.deps.consolidationConfig,
          conversationId,
          {
            memory: memoryMode,
            // The fold is a multi-second LLM call; same progress message
            // `new` and `park` send.
            onFolding: (id) => this.send(socket, { type: "finalizing", conversation_id: id }),
          },
        ),
      );

      this.send(socket, {
        type: "conversation_finalized",
        conversation_id: result.conversationId,
        conversation_title: result.conversationTitle,
        memory: result.memory,
        turns_folded: result.turnsFolded,
        turns_discarded: result.turnsDiscarded,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error("chat socket: finalize failed", { conversationId, memory: memoryMode, error: err });
      this.send(socket, { type: "error", message: `Finalize failed: ${message}` });
    }
  }

  /**
   * Return info about the current conversation.
   */
  private async handleInfo(
    socket: Socket,
    principalId: string,
    conversationId?: string,
  ): Promise<void> {
    let convId = conversationId;
    if (!convId) {
      const recent = await this.deps
        .db("conversations")
        .where("principal_id", principalId)
        .where("status", "active")
        .whereNot("origin", CONVERSATION_ORIGIN.monologue)
        .orderBy("updated_at", "desc")
        .first();
      convId = recent?.id as string | undefined;
    }

    if (!convId) {
      const info = this.resolveLocaleInfo(null);
      this.send(socket, {
        type: "info_response",
        conversation_id: null,
        conversation_title: null,
        model_alias: null,
        model_resolved: null,
        turn_count: 0,
        estimated_tokens: 0,
        consolidation_watermark: 0,
        consolidation_threshold: this.deps.consolidationConfig.thresholdTokens,
        locale: info.locale,
        locale_source: info.source,
      });
      return;
    }

    const conversation = await this.deps.db("conversations").where("id", convId).first();
    const alias = (conversation?.model_alias as string) ?? "default";

    let resolved: string;
    try {
      const resolution = resolveAlias(alias, this.deps.aliases);
      resolved = `${resolution.target.provider}/${resolution.target.model}`;
    } catch (error) {
      log.debug("chat socket: not an alias, showing it as given", { alias, error });
      resolved = alias;
    }

    const turnCount = await this.deps
      .db("turns")
      .where("conversation_id", convId)
      .whereNotNull("completed_at")
      .count("* as count")
      .first();

    // Load watermark and estimate tokens for live (unconsolidated) turns.
    const stateRow = await this.deps
      .db("memory_strategy_state")
      .where("strategy_name", this.deps.strategyName)
      .where("scope_kind", "conversation")
      .where("scope_id", convId)
      .first();
    const watermark = stateRow
      ? ((JSON.parse(stateRow.state as string).consolidation_watermark as number) ?? 0)
      : 0;

    const estimate = await estimateConversationTokens(this.deps.db, convId, watermark);

    const info = this.resolveLocaleInfo((conversation?.locale as string | null) ?? null);
    this.send(socket, {
      type: "info_response",
      conversation_id: convId,
      conversation_title: (conversation?.title as string) ?? null,
      model_alias: alias,
      model_resolved: resolved,
      turn_count: Number(turnCount?.count ?? 0),
      estimated_tokens: estimate.totalTokens,
      consolidation_watermark: watermark,
      consolidation_threshold: this.deps.consolidationConfig.thresholdTokens,
      locale: info.locale,
      locale_source: info.source,
    });
  }

  /**
   * List available model aliases and the current conversation's model.
   */
  private async handleModels(socket: Socket, principalId: string): Promise<void> {
    // Build alias list with resolved targets.
    const aliases: Array<{ name: string; target: string }> = [];
    for (const [name, entry] of Object.entries(this.deps.aliases)) {
      try {
        const resolved = resolveAlias(name, this.deps.aliases);
        aliases.push({
          name,
          target: `${resolved.target.provider}/${resolved.target.model}`,
        });
      } catch (error) {
        log.debug("chat socket: alias doesn't resolve, listing its raw target", { name, error });
        const raw = typeof entry === "string" ? entry : entry.model;
        aliases.push({ name, target: raw });
      }
    }

    // Get current conversation's model alias.
    const conversation = await this.deps
      .db("conversations")
      .where("principal_id", principalId)
      .where("status", "active")
      .whereNot("origin", CONVERSATION_ORIGIN.monologue)
      .orderBy("updated_at", "desc")
      .first();

    this.send(socket, {
      type: "models_list",
      aliases,
      current: (conversation?.model_alias as string) ?? null,
    });
  }

  /**
   * Switch the conversation's model alias.
   * Accepts an alias name or a direct "provider/model" target.
   */
  private async handleSetModel(
    socket: Socket,
    principalId: string,
    model: string,
    conversationId?: string,
  ): Promise<void> {
    // Validate: must be either a known alias or a valid "provider/model".
    try {
      resolveAlias(model, this.deps.aliases);
    } catch (error) {
      // Not a known alias — check if it's a direct "provider/model".
      log.debug("chat socket: not an alias, checking for provider/model", { model, error });
      if (!model.includes("/")) {
        this.send(socket, {
          type: "error",
          message: `Unknown model or alias: "${model}". Use /models to see available options.`,
        });
        return;
      }
      // It's a direct target — check that the provider exists.
      const provider = model.slice(0, model.indexOf("/"));
      if (!getProvider(provider)) {
        this.send(socket, {
          type: "error",
          message: `Provider "${provider}" is not configured.`,
        });
        return;
      }
    }

    // Find the target conversation.
    let convId = conversationId;
    if (!convId) {
      const recent = await this.deps
        .db("conversations")
        .where("principal_id", principalId)
        .where("status", "active")
        .whereNot("origin", CONVERSATION_ORIGIN.monologue)
        .orderBy("updated_at", "desc")
        .first();
      convId = recent?.id as string | undefined;
    }

    if (!convId) {
      this.send(socket, { type: "error", message: "No active conversation to set model on." });
      return;
    }

    // Update the conversation's model_alias.
    await this.deps.db("conversations").where("id", convId).update({
      model_alias: model,
      updated_at: new Date().toISOString(),
    });

    // Resolve for the confirmation message.
    let resolved: string;
    try {
      const resolution = resolveAlias(model, this.deps.aliases);
      resolved = `${resolution.target.provider}/${resolution.target.model}`;
    } catch (error) {
      log.debug("chat socket: not an alias, using it as a direct target", { model, error });
      resolved = model;
    }

    log.info("chat socket: model switched", { conversationId: convId, model, resolved });
    this.send(socket, { type: "model_set", model, resolved });
  }

  /**
   * Show the conversation's current model alias + resolved target.
   * New in M26 — complements `/models` (lists available) and
   * `/model <alias>` (switches) with a "what am I using right now?"
   * verb. Routes through the shared dispatcher.
   */
  private async handleShowModel(
    socket: Socket,
    principalId: string,
    conversationId?: string,
  ): Promise<void> {
    // If no conversation_id supplied, pick the most-recent socket-origin
    // conversation for this principal — matches the socket server's
    // other auto-resume behaviour (welcome, /chat fallback).
    let convId = conversationId ?? null;
    if (!convId) {
      const recent = await findMostRecentConversationByOrigin(this.deps.db, principalId, [
        CONVERSATION_ORIGIN.socket,
      ]);
      convId = (recent?.id as string | undefined) ?? null;
    }

    const result = await dispatchIntent(
      { kind: "show_model" },
      this.buildDispatchContext(socket, principalId, convId),
    );

    if (result.kind !== "show_model") {
      // Dispatcher shouldn't return anything else for this intent, but
      // be defensive about the type union.
      this.send(socket, {
        type: "error",
        message: result.kind === "error" ? result.message : "show_model dispatch failed",
      });
      return;
    }

    this.send(socket, {
      type: "model_show",
      conversation_id: result.conversation_id,
      alias: result.alias,
      resolved: result.resolved,
    });
  }

  /**
   * Build the shared dispatcher's context bundle from this socket
   * server's own deps. Lets handlers that want to delegate to the
   * shared dispatcher do so with one helper call. Surface-wide deps
   * (strategy, configs, locale chain, dream paths) come from
   * `this.deps`; per-call deps (principal, conversation) are arguments.
   */
  private buildDispatchContext(
    socket: Socket,
    principalId: string,
    conversationId: string | null,
  ): DispatchContext {
    return {
      db: this.deps.db,
      aliases: this.deps.aliases,
      strategyName: this.deps.strategyName,
      surface: "cli",
      principalId,
      isOperator: this.isOperator(socket),
      conversationId,
      conversationPlaceholderTitle: placeholderConversationTitle(this.deps.defaultLocale),
      defaultModelAlias: "default",
      consolidationConfig: this.deps.consolidationConfig,
      autoTitleConfig: this.deps.autoTitleConfig,
      shortTermDir: this.deps.shortTermDir,
      longTermDir: this.deps.longTermDir,
      coreMemoryPath: this.deps.coreMemoryPath,
      addressBookDir: this.deps.addressBookDir,
      dreamLockfilePath: this.deps.dreamLockfilePath,
      dreamSafety: this.deps.dreamSafety,
      dreamConfig: {
        modelAlias: this.deps.consolidationConfig.modelAlias,
        temperature: this.deps.consolidationConfig.temperature,
        maxTokens: this.deps.consolidationConfig.maxTokens,
      },
      defaultLocale: this.deps.defaultLocale,
      globalLocale: this.deps.globalLocale,
      hostLocale: this.deps.hostLocale,
      helpCommands: [...helpCommandsFor("cli")],
    };
  }

  /**
   * Reply to `avatar` with the image loaded at startup. No avatar is not
   * an error: the reply carries `avatar: null` so clients needn't match
   * error text. The same for every principal (M48).
   */
  private handleAvatar(socket: Socket): void {
    const avatar = this.deps.agentProfile.avatar;
    if (avatar === null) {
      this.send(socket, { type: "avatar_image", avatar: null });
      return;
    }
    this.send(socket, {
      type: "avatar_image",
      avatar: {
        sha256: avatar.sha256,
        mime: avatar.mime,
        width: avatar.width,
        height: avatar.height,
        data: avatar.bytes.toString("base64"),
      },
    });
  }

  /**
   * Run the dream consolidation process.
   */
  /**
   * Whether this connection's login is in `[chat] operators`. Anyone who
   * can chat connects over this socket (teammates through sycamore-web
   * too), so operator-only commands check the login, not just that the
   * peer authenticated.
   */
  private isOperator(socket: Socket): boolean {
    const login = this.connections.get(socket)?.login ?? null;
    if (login === null) return false;
    return (this.deps.operatorLogins ?? []).includes(login);
  }

  private async handleDream(socket: Socket): Promise<void> {
    if (!this.isOperator(socket)) {
      log.warn("chat socket: refused dream from a non-operator", {
        login: this.connections.get(socket)?.login ?? "unknown",
      });
      this.send(socket, { type: "error", message: DREAM_OPERATOR_ONLY_MESSAGE });
      return;
    }
    let result: Awaited<ReturnType<typeof runDream>>;
    try {
      result = await runDream(
        {
          db: this.deps.db,
          aliases: this.deps.aliases,
          strategyName: this.deps.strategyName,
          shortTermDir: this.deps.shortTermDir,
          longTermDir: this.deps.longTermDir,
          coreMemoryPath: this.deps.coreMemoryPath,
          addressBookDir: this.deps.addressBookDir,
          lockfilePath: this.deps.dreamLockfilePath,
          ...this.deps.dreamSafety,
        },
        {
          modelAlias: this.deps.consolidationConfig.modelAlias,
          temperature: this.deps.consolidationConfig.temperature,
          maxTokens: this.deps.consolidationConfig.maxTokens,
        },
      );
    } catch (err) {
      // Without a reply the client would wait for ever.
      log.error("socket: dream failed", err);
      const detail = err instanceof Error ? err.message : String(err);
      this.send(socket, { type: "error", message: `Dream failed: ${detail}` });
      return;
    }

    this.send(socket, {
      type: "dream_result",
      dreamed: result.dreamed,
      files_processed: result.filesProcessed,
      long_term_updated: result.longTermUpdated,
      core_updated: result.coreUpdated,
      bio_updates: result.bioUpdates,
      headlines_regenerated: result.headlinesRegenerated,
      duration_ms: result.durationMs,
    });
  }

  /**
   * Handle a rename message. If `title` is provided it is applied as a
   * manual rename. If `title` is omitted (or empty) the auto-titler
   * runs on demand, re-summarising even if the conversation has
   * already been auto-titled once — the operator explicitly asked and
   * the conversation may have more useful material now than it did on
   * the first auto-pass.
   */
  private async handleRename(
    socket: Socket,
    conversationId: string | undefined,
    title: string | undefined,
  ): Promise<void> {
    const convId = conversationId;
    if (!convId) {
      this.send(socket, { type: "error", message: "No conversation selected" });
      return;
    }

    // Ownership already checked in `handleMessage`.
    try {
      let finalTitle: string;
      let source: "manual" | "auto";
      if (title && title.trim().length > 0) {
        await applyManualTitle(this.deps.db, convId, title);
        finalTitle = (await this.getConversationTitle(convId)) ?? title.trim();
        source = "manual";
      } else {
        finalTitle = await generateAndApplyTitle(
          { db: this.deps.db, aliases: this.deps.aliases },
          this.deps.autoTitleConfig,
          convId,
        );
        source = "auto";
      }
      this.send(socket, {
        type: "conversation_renamed",
        conversation_id: convId,
        title: finalTitle,
        source,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.send(socket, { type: "error", message: `Rename failed: ${msg}` });
    }
  }

  /**
   * Fetch a page of a conversation's historic messages, for a client to seed
   * its UI / scroll back (protocol v2). A supplied `conversation_id` has
   * already passed the contact-scoped ownership gate in `handleMessage`
   * (see `isConversationOwnedBy`).
   */
  private async handleHistory(
    socket: Socket,
    principalId: string,
    conversationId: string | undefined,
    beforeSequence: number | undefined,
    limit: number | undefined,
  ): Promise<void> {
    try {
      const contact = await findContactByPrincipal(this.deps.db, principalId);
      const contactId = contact?.id as string | undefined;
      if (!contactId) {
        this.send(socket, { type: "error", message: "No conversation available" });
        return;
      }

      let convId: string;
      if (conversationId) {
        convId = conversationId;
      } else {
        const recent = await findMostRecentConversationByOrigin(this.deps.db, principalId, [
          CONVERSATION_ORIGIN.socket,
        ]);
        if (!recent) {
          this.send(socket, { type: "error", message: "No conversation available" });
          return;
        }
        convId = recent.id as string;
      }

      const page = await loadDisplayHistory(this.deps.db, convId, {
        beforeSequence,
        limit,
        includeAttachments: this.deps.isAttachmentsEnabled === true,
      });
      const conversation = await this.deps.db("conversations").where("id", convId).first("locale");
      const localeInfo = this.resolveLocaleInfo((conversation?.locale as string | null) ?? null);
      const pendingForms = await this.forms?.pendingFor(socket, convId);
      this.send(socket, {
        type: "history_page",
        conversation_id: convId,
        locale: localeInfo.locale,
        locale_source: localeInfo.source,
        messages: page.messages,
        has_more: page.hasMore,
        oldest_sequence: page.oldestSequence,
        ...(pendingForms !== undefined && { pending_forms: pendingForms }),
      });
    } catch (err) {
      log.error("chat socket: failed to fetch history", err);
      this.send(socket, { type: "error", message: "Failed to fetch history" });
    }
  }

  /**
   * List the caller's conversations (cross-surface), newest-first, for a
   * client's switcher. Scoped to the caller's contact (see `handleHistory`),
   * so it never exposes another contact's conversations.
   */
  private async handleConversations(
    socket: Socket,
    principalId: string,
    limit: number | undefined,
    beforeUpdatedAt: string | undefined,
  ): Promise<void> {
    try {
      const contact = await findContactByPrincipal(this.deps.db, principalId);
      const contactId = contact?.id as string | undefined;
      if (!contactId) {
        this.send(socket, { type: "conversations_list", conversations: [], has_more: false });
        return;
      }

      const page = await listConversationsForContact(this.deps.db, contactId, {
        limit,
        beforeUpdatedAt,
        includePrograms: this.deps.showProgramConversations,
        includeMonologues: this.deps.showMonologueConversations,
      });
      this.send(socket, {
        type: "conversations_list",
        conversations: page.conversations,
        has_more: page.hasMore,
      });
    } catch (err) {
      log.error("chat socket: failed to list conversations", err);
      this.send(socket, { type: "error", message: "Failed to list conversations" });
    }
  }

  /**
   * Whether a conversation belongs to the caller. Ownership is by
   * **contact** (the caller's self-contact), not `principal_id`: gateway
   * threads from other people can sit under the operator principal (the
   * pre-M38 collapse), so a principal match alone isn't proof the caller
   * is the person on the other end. An unknown id and someone else's id
   * both return false, so the caller can't probe which ids exist.
   */
  private async isConversationOwnedBy(
    principalId: string,
    conversationId: unknown,
  ): Promise<boolean> {
    if (typeof conversationId !== "string") return false;

    const contact = await findContactByPrincipal(this.deps.db, principalId);
    if (!contact) return false;

    const owned = (await this.deps
      .db("conversations")
      .where("id", conversationId)
      .where("contact_id", contact.id)
      .first("id")) as { id: string } | undefined;
    return owned !== undefined;
  }

  /**
   * What the caller may do with a conversation: `owned` (their own, see
   * `isConversationOwnedBy`), `monologue` (the agent's inner monologue, M50:
   * readable only when `showMonologueConversations` is on, and never
   * writable), or `none`.
   */
  private async conversationAccess(
    principalId: string,
    conversationId: unknown,
  ): Promise<"owned" | "monologue" | "none"> {
    if (await this.isConversationOwnedBy(principalId, conversationId)) return "owned";
    if (typeof conversationId !== "string") return "none";
    if (!this.deps.showMonologueConversations) return "none";
    const isMonologue = await isMonologueConversation(this.deps.db, conversationId);
    return isMonologue ? "monologue" : "none";
  }

  private async getConversationTitle(convId: string): Promise<string | null> {
    const row = (await this.deps.db("conversations").where("id", convId).first("title")) as
      { title: string } | undefined;
    return row?.title ?? null;
  }

  /**
   * Walk the locale-resolution chain for a conversation and report
   * both the effective value and which rung it came from. Used by
   * `/info`, `welcome`, `new_conversation` and `history_page` so a
   * client can distinguish an explicit override from
   * an inherited default. Mirrors the chain `resolveLocale` walks.
   */
  private resolveLocaleInfo(conversationLocale: string | null): {
    locale: string;
    source: LocaleSource;
  } {
    if (conversationLocale && conversationLocale.trim().length > 0) {
      return { locale: conversationLocale, source: "conversation" };
    }
    if (this.deps.globalLocale && this.deps.globalLocale.trim().length > 0) {
      return { locale: this.deps.globalLocale, source: "global" };
    }
    if (this.deps.hostLocale && this.deps.hostLocale.trim().length > 0) {
      return { locale: this.deps.hostLocale, source: "host" };
    }
    return { locale: this.deps.defaultLocale, source: "fallback" };
  }

  /**
   * Receive a file (M55): check, scan and save it, reply `upload_saved`, and
   * run a chat turn when it came with a message. Refusals are `error`s with
   * wording the client can show as it is. The conversation's ownership was
   * checked in `handleMessage`.
   */
  private async handleUpload(
    socket: Socket,
    principalId: string,
    msg: UploadMessage,
  ): Promise<void> {
    const uploads = this.deps.uploads;
    if (uploads === undefined) {
      this.send(socket, { type: "error", message: "This agent doesn't accept files." });
      return;
    }

    const isWellFormed =
      typeof msg.conversation_id === "string" &&
      msg.conversation_id.length > 0 &&
      typeof msg.filename === "string" &&
      msg.filename.trim().length > 0 &&
      typeof msg.data === "string" &&
      typeof msg.sha256 === "string" &&
      (msg.message === undefined || typeof msg.message === "string");
    if (!isWellFormed) {
      log.warn("chat socket: refused a malformed upload", { principalId });
      this.send(socket, {
        type: "error",
        message: "An upload needs conversation_id, filename, data and sha256.",
      });
      return;
    }

    let receipt;
    try {
      const contact = await findContactByPrincipal(this.deps.db, principalId);
      receipt = await receiveUpload(
        this.deps.db,
        {
          conversationId: msg.conversation_id,
          contactId: contact?.id ?? null,
          principalId,
          filename: msg.filename,
          data: msg.data,
          sha256: msg.sha256,
        },
        uploads.policy,
        uploads.paths,
      );
    } catch (err) {
      log.error("chat socket: upload failed", err);
      this.send(socket, {
        type: "error",
        message: "Something went wrong saving that file, so it was not saved.",
      });
      return;
    }

    if (receipt.status === "refused") {
      this.send(socket, { type: "error", message: receipt.message });
      return;
    }

    this.send(socket, {
      type: "upload_saved",
      conversation_id: msg.conversation_id,
      upload_id: receipt.uploadId,
      filename: receipt.filename,
      saved_path: receipt.savedPath,
      size_bytes: receipt.sizeBytes,
    });

    const hasMessage = msg.message !== undefined && msg.message.trim().length > 0;
    if (!hasMessage) return;
    await this.handleChat(
      socket,
      principalId,
      msg.message ?? "",
      msg.conversation_id,
      msg.progress === true,
    );
  }

  /**
   * Send the bytes of a file the agent attached (M59). The conversation's
   * ownership was checked in `handleMessage`; `readAttachment` checks the
   * attachment belongs to it, hasn't expired and hasn't changed. Every
   * refusal carries the `attachment_id`.
   */
  private async handleAttachmentFetch(socket: Socket, msg: AttachmentFetchMessage): Promise<void> {
    const attachmentId = typeof msg.attachment_id === "string" ? msg.attachment_id : "";
    const refuseFetch = (message: string): void => {
      this.send(socket, { type: "error", message, attachment_id: attachmentId });
    };

    if (!this.deps.isAttachmentsEnabled) {
      refuseFetch("This agent doesn't send attachments.");
      return;
    }
    const isWellFormed =
      typeof msg.conversation_id === "string" &&
      msg.conversation_id.length > 0 &&
      attachmentId.length > 0;
    if (!isWellFormed) {
      refuseFetch("An attachment_fetch needs conversation_id and attachment_id.");
      return;
    }

    try {
      const outcome = await readAttachment(this.deps.db, msg.conversation_id, attachmentId);
      if (outcome.status === "refused") {
        refuseFetch(outcome.message);
        return;
      }
      this.send(socket, {
        type: "attachment_data",
        conversation_id: msg.conversation_id,
        attachment_id: attachmentId,
        filename: outcome.attachment.filename,
        mime: outcome.attachment.mime,
        sha256: outcome.attachment.sha256,
        data: outcome.bytes.toString("base64"),
      });
      log.info("chat socket: attachment sent", {
        conversationId: msg.conversation_id,
        attachmentId,
        sizeBytes: outcome.bytes.length,
      });
    } catch (err) {
      log.error("chat socket: attachment fetch failed", { attachmentId, error: err });
      refuseFetch("Something went wrong reading that attachment.");
    }
  }

  /**
   * Handle a chat message: dispatch through Flow A and return the response.
   * If the LLM returns tool_use blocks, execute them and loop until the
   * model produces an end_turn.
   */
  /** The tools a chat turn on this connection offers: `form_open` only if it can show forms. */
  private toolsFor(socket: Socket): CanonicalToolDef[] {
    const canShowForms = this.forms?.canShowForms(socket) ?? false;
    return this.deps
      .getEnabledTools()
      .filter((tool) => canShowForms || tool.name !== FORM_OPEN_TOOL);
  }

  private async handleChat(
    socket: Socket,
    principalId: string,
    message: string,
    conversationId: string | undefined,
    isProgressRequested: boolean,
    formNote?: string,
  ): Promise<void> {
    const startTime = Date.now();

    if (!message || message.trim().length === 0) {
      this.send(socket, { type: "error", message: "Message is empty" });
      return;
    }

    // Set once the in-flight turn exists and cleared once it's completed,
    // so the catch below can settle a turn that failed part-way. Left
    // in flight, it would hold the conversation busy until a restart.
    let unsettledTurnId: string | undefined;
    try {
      // Get or create conversation.
      let convId: string;
      if (conversationId) {
        // Ownership already checked in `handleMessage`.
        convId = conversationId;
      } else {
        // Auto-resume the most recent socket-origin conversation, or
        // create a fresh one. Same origin filter as the welcome so the
        // two can't drift (M27.D5 / CONVERSATION_ORIGIN).
        const recent = await findMostRecentConversationByOrigin(this.deps.db, principalId, [
          CONVERSATION_ORIGIN.socket,
        ]);
        if (recent) {
          convId = recent.id as string;
        } else {
          const preview = message.length > 60 ? message.slice(0, 60) + "..." : message;
          convId = await createConversation(this.deps.db, {
            principalId,
            title: preview,
            modelAlias: "default",
            origin: CONVERSATION_ORIGIN.socket,
          });
        }
      }

      // Everything from here on runs one turn at a time per conversation.
      await this.conversationGate.run(
        convId,
        async () => {
          // Resolve the conversation's model alias.
          const conversation = await this.deps.db("conversations").where("id", convId).first();
          const alias = (conversation?.model_alias as string) ?? "default";

          const resolved = resolveAlias(alias, this.deps.aliases);
          const provider = getProvider(resolved.target.provider);
          if (!provider) {
            this.send(socket, {
              type: "error",
              message: `Provider "${resolved.target.provider}" is not configured`,
            });
            return;
          }

          // M33.8c: chat-driven image auto-attach. Detects absolute paths
          // in the message, scales + base64s them, and attaches as
          // contentBlocks on the human trigger. Capability-gated against
          // the resolved alias — refuses loudly when the model is
          // text-only.
          const attachResult = await applyChatAttach({
            text: message,
            allowlist: this.deps.inboundMediaPaths ?? [],
            modelModalities: await lookupTargetModalities(resolved.target),
            modelAlias: alias,
          });
          if (attachResult.kind === "refuse") {
            this.send(socket, { type: "error", message: attachResult.refusalMessage });
            return;
          }

          // M55: a note about any uploaded file in this conversation that the
          // agent hasn't filed yet. Worked out now and stored with the trigger.
          const fileNote =
            this.deps.uploads === undefined
              ? undefined
              : await buildWaitingFileNote(this.deps.db, convId, this.deps.uploads);

          // Input forms: what a submitted form brought back, and any form
          // that expired unanswered since the last turn here.
          const expiredFormsNote = await this.forms?.expiredNoteFor(convId);
          const combinedFormNote = [formNote, expiredFormsNote]
            .filter((note): note is string => note !== undefined && note.length > 0)
            .join("\n");

          // Render trigger and create in-flight turn.
          const trigger: HumanTrigger = {
            kind: "human",
            text: message,
            ...(attachResult.contentBlocks.length > 0 && {
              contentBlocks: attachResult.contentBlocks,
            }),
            ...(fileNote !== undefined && { fileNote }),
            ...(combinedFormNote.length > 0 && { formNote: combinedFormNote }),
          };
          const userMessage = renderTriggerAsUserMessage(trigger);
          const { turnId, createdAt } = await createInflightTurn(this.deps.db, {
            conversationId: convId,
            trigger,
            modelAlias: alias,
          });
          unsettledTurnId = turnId;

          // Mark the inbound request in the log, the same way the WhatsApp gateway
          // used to log "inbound routed to conversation". The socket lands chat turns on an
          // open connection, so without this an operator tailing journalctl sees
          // nothing until "turn completed" — and a turn that hangs mid-dispatch
          // shows no start at all. This pairs with that completed line to bracket
          // each turn, so a missing "completed" is a clear "stuck" signal.
          log.info("chat socket: turn started", {
            conversationId: convId,
            turnId,
            model: alias,
            chars: message.length,
          });

          // Load the principal's contact for the peer-identity block: a
          // "You are speaking with {name}" anchor plus the bio markdown and
          // DOB-derived age line. The anchor matters once an agent has more
          // than one human principal; without it the model guesses who is
          // on the socket (same fix as the gateway path, 9d2d516).
          const contact = await findContactByPrincipal(this.deps.db, principalId);

          // Load consolidation watermark so we skip already-consolidated turns.
          const stateRow = await this.deps
            .db("memory_strategy_state")
            .where("strategy_name", this.deps.strategyName)
            .where("scope_kind", "conversation")
            .where("scope_id", convId)
            .first();
          const watermark = stateRow
            ? ((JSON.parse(stateRow.state as string).consolidation_watermark as number) ?? 0)
            : 0;

          // Resolve locale for this dispatch (M22a). Used both for the
          // system-prompt hint and for tool-layer decisions like
          // `web_fetch`'s Accept-Language.
          const dispatchLocale = resolveLocale({
            conversationLocale: (conversation?.locale as string | null) ?? null,
            globalLocale: this.deps.defaultLocale,
          });

          const contactBio = contact
            ? await buildPeerIdentityBlock(contact, this.deps.addressBookDir, dispatchLocale)
            : null;

          // Address-book roster: lightweight per-contact awareness for
          // every other contact in the operator's book. Built once per
          // request — the JIT regen path inside catches headlines that
          // were NULL'd by an agent tool since the last dream.
          const addressBookRoster = await buildAddressBookRosterBlock({
            db: this.deps.db,
            addressBookDir: this.deps.addressBookDir,
            aliases: this.deps.aliases,
            modelAlias: this.deps.consolidationConfig.modelAlias,
            currentPrincipalId: principalId,
          });

          // Build the initial request.
          const canonicalRequest = await buildChatRequest(
            {
              conversationId: convId,
              userMessage,
              userMessageSentAt: createdAt,
              target: resolved.target,
              modelAlias: alias,
              tools: this.toolsFor(socket),
              maxTokens: resolved.params.maxTokens ?? this.deps.defaultMaxTokens,
              temperature: resolved.params.temperature,
              topP: resolved.params.topP,
              contactBio: contactBio ?? undefined,
              addressBookRoster: addressBookRoster ?? undefined,
              consolidationWatermark: watermark,
              locale: dispatchLocale,
              helpersRoot: this.deps.helpersRoot,
              directoryHints: this.deps.directoryHints,
            },
            this.deps.db,
            this.deps.memoryStrategy,
          );

          // Dispatch with tool execution loop (shared helper — M9.0).
          // On provider errors we write the request and the error payload to
          // capture (if enabled) before rethrowing, so we can diagnose things
          // like the Anthropic-direct 400 that surfaced M9.16.
          let response, allContent, allToolResults, totalUsage;
          // Activity signal (M39): mark this turn in-flight across the
          // dispatch; end() fires in finally so a thrown turn can't leave the
          // counter stuck "working". Contact is null — the chat socket is the
          // local operator, not a per-message gateway contact.
          const turnHandle = this.deps.activityTracker?.beginTurn({
            flow: "conversation",
            model: alias,
            contact: null,
            trigger: "human",
            conversationId: convId,
            turnId,
          });
          let turnOk = false;
          try {
            const modelModalities = await lookupTargetModalities(canonicalRequest.target);
            ({ response, allContent, allToolResults, totalUsage } = await dispatchWithToolLoop(
              canonicalRequest,
              provider,
              {
                toolRegistry: this.deps.toolRegistry,
                flow: "conversation",
                maxToolRounds: this.deps.maxToolRounds,
                onProgress: isProgressRequested
                  ? (event) => this.sendProgress(socket, convId, turnId, event)
                  : undefined,
                toolContext: {
                  env: config.env,
                  flow: "conversation",
                  db: this.deps.db,
                  principalId,
                  conversation: { id: convId, turnId },
                  locale: dispatchLocale,
                  modelModalities,
                  isSocketChat: true,
                  canShowForms: this.forms?.canShowForms(socket) ?? false,
                },
              },
            ));
            turnOk = true;
          } catch (err) {
            this.writeCaptureError(socket, canonicalRequest, err);
            throw err;
          } finally {
            turnHandle?.end(turnOk ? "completed" : "error");
          }

          // Store allContent (all rounds, including intermediate tool_use blocks)
          // rather than just the final response.content, so conversation history
          // reconstruction can produce the proper interleaved sequence. Likewise
          // store the round-summed `totalUsage`, not the final round's usage — a
          // build-heavy turn can run 20+ tool rounds, and the final round alone
          // wildly undercounts what the turn actually cost. The stored turn already
          // represents the whole turn (allContent); its usage should too.
          const storedResponse = { ...response, content: allContent, usage: totalUsage };
          await completeTurn(this.deps.db, turnId, storedResponse, allToolResults);
          unsettledTurnId = undefined;

          // Write capture files if capture is enabled for this connection.
          this.writeCapture(socket, canonicalRequest, response);

          // Post-turn maintenance: compression sweep + auto-title +
          // consolidate-if-needed. Runs in the background so the user
          // isn't blocked on summarisation work. Shared with the
          // scheduler's trigger runner so every surface gets the same
          // treatment.
          const sweepConfig = this.deps.compressionSweepConfig ?? DEFAULT_SWEEP_CONFIG;
          void this.backgroundWork.track(
            runPostTurnMaintenance(
              {
                db: this.deps.db,
                memoryStrategy: this.deps.memoryStrategy,
                aliases: this.deps.aliases,
                strategyName: this.deps.strategyName,
                shortTermDir: this.deps.shortTermDir,
                compressionSweepConfig: sweepConfig,
                consolidationConfig: this.deps.consolidationConfig,
                autoTitleConfig: this.deps.autoTitleConfig,
                catalogue: this.deps.catalogue,
              },
              convId,
              {
                onTitleChanged: (conversationId, title) => {
                  this.send(socket, {
                    type: "conversation_renamed",
                    conversation_id: conversationId,
                    title,
                    source: "auto",
                  });
                },
              },
            ).catch((err) => {
              log.error("post-turn maintenance failed", { conversationId: convId, error: err });
            }),
          );

          const elapsed = Date.now() - startTime;

          log.info("chat socket: turn completed", {
            conversationId: convId,
            turnId,
            provider: response.provider,
            model: response.model,
            elapsed,
          });

          // M59: files the agent attached with chat_attach during this turn.
          const attachments = this.deps.isAttachmentsEnabled
            ? ((await listAttachmentsForTurns(this.deps.db, [turnId])).get(turnId) ?? [])
            : [];

          this.send(socket, {
            type: "response",
            conversation_id: convId,
            turn_id: turnId,
            content: allContent,
            ...(attachments.length > 0 && { attachments }),
            stop_reason: response.stopReason,
            model: response.model,
            provider: response.provider,
            usage: totalUsage,
            elapsed_ms: elapsed,
          });

          // Input forms: show any form this turn opened, after its reply.
          await this.forms?.deliverOpenedSince(socket, convId, createdAt);
        },
        CHAT_LIMITS.MAX_WAITING_TURNS_PER_CONVERSATION,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ConversationBusyError) {
        log.warn("chat socket: refused a message, conversation busy", {
          conversationId: err.conversationId,
        });
        this.send(socket, { type: "error", message: msg });
        return;
      }
      log.error("chat socket: dispatch failed", { turnId: unsettledTurnId, error: msg });
      if (unsettledTurnId !== undefined) {
        try {
          await failTurn(this.deps.db, unsettledTurnId, msg);
        } catch (settleErr) {
          // Startup recovery marks it interrupted on the next restart.
          log.error("chat socket: could not mark the failed turn as failed", {
            turnId: unsettledTurnId,
            error: settleErr,
          });
        }
      }
      this.send(socket, { type: "error", message: msg });
    }
  }

  // ── Capture ─────────────────────────────────────────────────────

  /**
   * Handle a /capture command: on, off, flush, or status.
   */
  private handleCapture(socket: Socket, action: string): void {
    const state = this.connections.get(socket);
    if (!state) return;

    const dir = this.deps.capturesDir;

    switch (action) {
      case "on":
        state.captureEnabled = true;
        mkdirSync(dir, { recursive: true });
        this.send(socket, this.buildCaptureStatus(state));
        break;

      case "off":
        state.captureEnabled = false;
        this.send(socket, this.buildCaptureStatus(state));
        break;

      case "flush": {
        if (existsSync(dir)) {
          const files = readdirSync(dir).filter((file) => file.endsWith(".json"));
          for (const file of files) {
            rmSync(join(dir, file));
          }
          log.info("capture: flushed", { count: files.length, dir });
        }
        this.send(socket, this.buildCaptureStatus(state));
        break;
      }

      case "status":
        this.send(socket, this.buildCaptureStatus(state));
        break;

      default:
        this.send(socket, {
          type: "error",
          message: `Unknown capture action: "${action}". Use on, off, flush, or status.`,
        });
    }
  }

  /**
   * Build a capture_status response.
   */
  private buildCaptureStatus(state: ConnectionState): ServerMessage {
    const dir = this.deps.capturesDir;
    let fileCount = 0;
    if (existsSync(dir)) {
      fileCount = readdirSync(dir).filter((file) => file.endsWith(".json")).length;
    }
    return {
      type: "capture_status",
      enabled: state.captureEnabled,
      file_count: fileCount,
      directory: dir,
    };
  }

  /**
   * Write a request/response capture pair to disk if capture is enabled
   * for this connection.
   */
  private writeCapture(
    socket: Socket,
    request: CanonicalRequest,
    response: CanonicalResponse,
  ): void {
    const state = this.connections.get(socket);
    if (!state?.captureEnabled) return;

    const dir = this.deps.capturesDir;
    mkdirSync(dir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");

    writeFileSync(
      join(dir, `${timestamp}-request.json`),
      JSON.stringify(request, null, 2),
      "utf-8",
    );
    writeFileSync(
      join(dir, `${timestamp}-response.json`),
      JSON.stringify(response, null, 2),
      "utf-8",
    );

    log.debug("capture: written", { timestamp, dir });
  }

  /**
   * Write a request + error pair to the capture dir when a provider
   * round-trip fails. Mirrors writeCapture() but emits `-error.json`
   * instead of `-response.json`.
   */
  private writeCaptureError(socket: Socket, request: CanonicalRequest, err: unknown): void {
    const state = this.connections.get(socket);
    if (!state?.captureEnabled) return;

    const dir = this.deps.capturesDir;
    mkdirSync(dir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");

    const payload = {
      message: err instanceof Error ? err.message : String(err),
      name: err instanceof Error ? err.name : undefined,
      stack: err instanceof Error ? err.stack : undefined,
    };

    writeFileSync(
      join(dir, `${timestamp}-request.json`),
      JSON.stringify(request, null, 2),
      "utf-8",
    );
    writeFileSync(join(dir, `${timestamp}-error.json`), JSON.stringify(payload, null, 2), "utf-8");

    log.info("capture: error written", { timestamp, dir });
  }

  /**
   * Send a JSON message to the client, newline-terminated.
   */
  /**
   * Forward one dispatch progress event to the client as a `progress`
   * message. Text and tool input are clipped: progress is a glance at
   * what the turn is doing, and the full blocks arrive in the `response`.
   */
  private sendProgress(
    socket: Socket,
    conversationId: string,
    turnId: string,
    event: DispatchProgressEvent,
  ): void {
    const base = { type: "progress", conversation_id: conversationId, turn_id: turnId } as const;

    if (event.kind === "assistant_text") {
      this.send(socket, {
        ...base,
        round: event.round,
        kind: "assistant_text",
        text: clipText(event.text, PROGRESS_LIMITS.ASSISTANT_TEXT_MAX_CHARS),
      });
      return;
    }

    if (event.kind === "tool_start") {
      this.send(socket, {
        ...base,
        round: event.round,
        kind: "tool_start",
        tool_use_id: event.toolUseId,
        tool_name: event.name,
        input_summary: summariseToolInput(event.input),
      });
      return;
    }

    this.send(socket, {
      ...base,
      round: event.round,
      kind: "tool_end",
      tool_use_id: event.toolUseId,
      tool_name: event.name,
      is_error: event.isError,
      elapsed_ms: event.elapsedMs,
    });
  }

  private send(socket: Socket, msg: ServerMessage): void {
    if (!socket.writable) return;
    const isOverHardLimit = socket.writableLength > this.limits.OUTBOUND_HARD_LIMIT_BYTES;
    if (isOverHardLimit) {
      this.closeSlowClient(socket, "its unread replies passed the hard limit");
      return;
    }
    socket.write(JSON.stringify(msg) + "\n");
    this.watchOutboundBacklog(socket);
  }
}

function isCloseMemoryMode(value: unknown): value is CloseMemoryMode {
  return value === CLOSE_MEMORY_MODE.fold || value === CLOSE_MEMORY_MODE.discard;
}
