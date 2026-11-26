/**
 * Tool system type definitions.
 *
 * Covers the six tool categories, four-layer enablement, canonical schema
 * rendering, and the trust-data rule.
 */

import type { Knex } from "knex";
import type { NodeEnvironment } from "../constants.js";
import type { ModelModalities } from "../providers/base.js";
import type { ToolResultContentBlock } from "../providers/types.js";
import type { ProgramDirective } from "../programs/types.js";

// ── Union types ───────────────────────────────────────────────────

export const TOOL_CATEGORIES = [
  "system",
  "web",
  "outbound",
  "inbound_mail",
  "introspection",
  "control",
] as const;
export type ToolCategory = (typeof TOOL_CATEGORIES)[number];

export const CAPABILITY_TAGS = [
  "reads_filesystem",
  "writes_filesystem",
  "network_egress",
  "network_ingress",
  "shell_access",
  "trust_data_read",
  "trust_data_propose",
  "sends_message",
] as const;
export type CapabilityTag = (typeof CAPABILITY_TAGS)[number];

export const AVAILABILITY_CONTEXTS = [
  "conversation",
  "task_iteration",
  "handler",
  "always",
] as const;
export type AvailabilityContext = (typeof AVAILABILITY_CONTEXTS)[number];

/**
 * Which flow is dispatching an LLM request. Narrower than
 * `AvailabilityContext` — no `always` — because every actual dispatch
 * happens in exactly one of these three flows.
 */
export const FLOW_KINDS = ["conversation", "task_iteration", "handler"] as const;
export type FlowKind = (typeof FLOW_KINDS)[number];

export const COST_HINTS = ["cheap", "medium", "expensive"] as const;
export type CostHint = (typeof COST_HINTS)[number];

// ── Canonical schema (provider-neutral) ───────────────────────────

/** The shape returned by `toCanonicalSchema()` — one per tool, adapted per provider downstream. */
export interface CanonicalToolSchema {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

// ── Tool result and context ───────────────────────────────────────

export interface SideEffectRef {
  kind: string;
  detail: string;
}

/** Every tool handler returns this — never throws. */
export interface ToolResult<T = unknown> {
  success: boolean;
  content: T;
  /**
   * Optional rich content for the resulting `tool_result` block. When
   * set, the dispatch layer adopts this as the tool_result's `content`
   * array (preserving image blocks, etc.); when unset, the dispatch
   * layer falls back to stringifying `content` for the legacy text-only
   * path (M33).
   */
  contentBlocks?: ToolResultContentBlock[];
  error?: { code: string; message: string };
  side_effects?: SideEffectRef[];
}

/**
 * Context passed to every tool handler at dispatch time.
 *
 * Minimal for now — Principal, dispatch types, DB handle, and AuditLogger
 * will be added as their milestones land (M4, M6, M8, M9). The current
 * shape carries enough for M3's needs (environment check for dev_only).
 */
export interface ToolContext {
  env: NodeEnvironment;
  /** Which flow is currently dispatching. Added in M9.0 so tools can branch on origin where it matters. */
  flow: FlowKind;
  /**
   * Database handle for tools that mutate state (task-control tools,
   * task_create, task_update, etc.). Optional — most read-only tools
   * don't need it. Added in M9.5.
   */
  db?: Knex;
  /**
   * Task identifiers present when dispatching a task iteration (Flow B).
   * Required by the always-present task-control tools. Missing in
   * Flow A and Flow C. Added in M9.5.
   */
  task?: {
    id: string;
    iterationId: string;
    /**
     * Absolute path to this task's workspace directory. Used by tools
     * that need to sandbox writes/reads to the task's own scratch
     * space (e.g. `file_write`'s default validation).
     */
    workspacePath: string;
  };
  /**
   * Owning principal for this dispatch. Required by task-management
   * tools for ownership checks (task_cancel / task_unblock /
   * task_update). Added in M9.6.
   */
  principalId?: string;
  /**
   * Parent conversation context for this dispatch. Present in Flow A;
   * used by `task_create` to link a newly-spawned task back to the
   * conversation that asked for it. Added in M9.6.
   */
  conversation?: {
    id: string;
    turnId?: string;
  };
  /**
   * Resolved BCP-47 locale for this dispatch, walked through the
   * task → conversation → global → host OS → hard-fallback chain by
   * the caller. Consumed by tools that make locale-dependent decisions
   * (e.g. `web_fetch`'s `Accept-Language` header). Optional: tools that
   * need a locale fall back to their own configured default when
   * absent, so the context is always safe to omit. Added in M22a.
   */
  locale?: string;
  /**
   * True only for a chat turn that arrived over the chat socket, whose reply
   * goes to a client that can fetch attachments (M59). Programs, daydreams,
   * the monologue and scheduled triggers also dispatch as `"conversation"`,
   * but nobody there can download a file, so `chat_attach` refuses unless
   * this is set.
   */
  isSocketChat?: boolean;
  /**
   * True only for a chat-socket turn whose connection said, in
   * `client_hello`, that it can show forms. `form_open` refuses otherwise:
   * nobody would see the form.
   */
  canShowForms?: boolean;
  /**
   * Input modalities the resolved target model accepts, looked up
   * from the catalogue at dispatch time. Consumed by tools that emit
   * non-text content (image bytes, audio, etc.) so they can refuse
   * loudly when the model is text-only rather than letting the
   * adapter drop the bytes silently. Absent when the catalogue
   * isn't initialised (test setups) or the resolved model isn't
   * known — tools should treat absence as "unknown; do not assume
   * support." Added in M33.2.
   */
  modelModalities?: ModelModalities;
  /**
   * Program-iteration control plane (M46.1). Present only when dispatching a
   * program iteration; carries the running program's id and the sink the
   * `program_directive` tool records its directive into — the executor reads it
   * back after the iteration and applies it deterministically. Absent in every
   * other flow, so `program_directive` (which requires it) fails safe if it
   * somehow reaches a chat/task/handler dispatch.
   */
  program?: {
    id: string;
    recordDirective: (directive: ProgramDirective) => void;
  };
  // Future fields (added as milestones land):
  // principal: Principal;
  // audit: AuditLogger;
  // wake(): void;
}

// ── Tool interface ────────────────────────────────────────────────

export interface Tool<TInput = unknown, TOutput = unknown> {
  /** snake_case, unique within the registry. */
  readonly name: string;

  /** For the LLM — concise, explains when to use this tool. */
  readonly description: string;

  /** JSON Schema for the tool's input, validated before dispatch. */
  readonly input_schema: Record<string, unknown>;

  /** Functional grouping. */
  readonly category: ToolCategory;

  /** Informational tags describing what this tool touches. */
  readonly capability_tags: readonly CapabilityTag[];

  /** Principal credential must carry these scopes. */
  readonly required_scopes: readonly string[];

  /** Dispatch contexts where this tool is available. */
  readonly available_in: readonly AvailabilityContext[];

  /** Max execution time in seconds. */
  readonly timeout_seconds: number;

  /** Hint for cost-aware dispatch decisions. */
  readonly cost_hint: CostHint;

  /** If true, rejected unless NODE_ENV=development. */
  readonly dev_only: boolean;

  /** If false, cannot be exposed via MCP even by operator config. */
  readonly mcp_exposable: boolean;

  /** Return the provider-neutral schema for this tool. */
  toCanonicalSchema(): CanonicalToolSchema;

  /** Execute the tool. Must never throw — wrap errors in ToolResult. */
  handler(input: TInput, context: ToolContext): Promise<ToolResult<TOutput>>;
}
