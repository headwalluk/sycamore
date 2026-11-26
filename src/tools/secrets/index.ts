/**
 * Secret tools — `secret_get`, `secret_list`, `secret_set`,
 * `secret_delete`. Factory-style: each instance closes over the
 * operator-configured backend so the tool handlers don't have to
 * re-resolve config on every call.
 *
 * `secret_set` and `secret_delete` are gated to `conversation`-only
 * dispatch context per the planning doc — mutating the trust-adjacent
 * credential store should only happen when the operator is watching.
 * The four-layer enablement model (available_in) enforces this at
 * the request-building layer; tool handlers don't need to re-check.
 */

import { formatLocalTime, formatRelativeTime } from "../../lib/local-time.js";
import { log } from "../../lib/log.js";
import type { SecretsBackend } from "../../secrets/backend.js";
import { validateSecretName } from "../../secrets/validation.js";
import { asOf } from "../result-times.js";
import type { Tool, ToolResult } from "../types.js";

// ── secret_get ────────────────────────────────────────────────────

interface GetInput {
  name: string;
}
interface GetOutput {
  name: string;
  label: string;
  created_at: string;
  created_local: string;
  created_relative: string;
  updated_at: string;
  updated_local: string;
  updated_relative: string;
  /** How to use the secret without its value entering the conversation. */
  how_to_use: string;
  /** Local time of this call: what `*_relative` is relative to. */
  as_of: string;
}

/** A secret's timestamps in UTC, local and relative form (M58). */
interface SecretTimes {
  created_at: string;
  created_local: string;
  created_relative: string;
  updated_at: string;
  updated_local: string;
  updated_relative: string;
}

function secretTimes(entry: { createdAt: string; updatedAt: string }, now: Date): SecretTimes {
  return {
    created_at: entry.createdAt,
    created_local: formatLocalTime(entry.createdAt),
    created_relative: formatRelativeTime(entry.createdAt, now),
    updated_at: entry.updatedAt,
    updated_local: formatLocalTime(entry.updatedAt),
    updated_relative: formatRelativeTime(entry.updatedAt, now),
  };
}

/** Get output for a failed lookup: no secret, so no times. */
function emptyGetOutput(name: string): GetOutput {
  return {
    name,
    label: "",
    created_at: "",
    created_local: "",
    created_relative: "",
    updated_at: "",
    updated_local: "",
    updated_relative: "",
    how_to_use: "",
    as_of: "",
  };
}

/**
 * The instruction returned in place of a value: the exact shell_exec call,
 * with this secret's name, so the safe route is also the easy one.
 */
function howToUse(name: string): string {
  const envVar = name.toUpperCase();
  return (
    `The value isn't returned: secrets never enter the conversation. To use it in a ` +
    `command, call shell_exec with secrets: { "${envVar}": "${name}" } and write ` +
    `$${envVar} in the command. Sycamore puts the value straight into the command's ` +
    `environment.`
  );
}

function createSecretGetTool(backend: SecretsBackend): Tool<GetInput, GetOutput> {
  return {
    name: "secret_get",
    description:
      "Check an agent-level secret by name: whether it exists, its label and " +
      "timestamps, and how to use it. It never returns the value: secret values " +
      "don't enter the conversation. To use a secret in a command, call " +
      "`shell_exec` with its `secrets` field and reference the env var. Names " +
      "follow the `<service>_<role>` convention (`vulnz_password`, " +
      "`brave_search_key`). Every call is audit-logged with the dispatch context.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Secret name. snake_case, matches `<service>_<role>`.",
        },
      },
      required: ["name"],
    },
    category: "introspection",
    capability_tags: ["trust_data_read"],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration", "handler"],
    timeout_seconds: 5,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: false,

    toCanonicalSchema() {
      return { name: this.name, description: this.description, input_schema: this.input_schema };
    },

    async handler(input: GetInput, context): Promise<ToolResult<GetOutput>> {
      try {
        validateSecretName(input.name);
      } catch (err) {
        return {
          success: false,
          content: emptyGetOutput(input.name),
          error: {
            code: "invalid_name",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }

      const entry = await backend.get(input.name);
      log.info("secret_get", {
        name: input.name,
        found: entry !== null,
        flow: context?.flow,
        conversationId: context?.conversation?.id,
        taskId: context?.task?.id,
      });

      if (!entry) {
        return {
          success: false,
          content: emptyGetOutput(input.name),
          error: { code: "not_found", message: `Secret "${input.name}" not found.` },
        };
      }

      const now = new Date();
      return {
        success: true,
        content: {
          name: entry.name,
          label: entry.label,
          ...secretTimes(entry, now),
          how_to_use: howToUse(entry.name),
          as_of: asOf(now),
        },
      };
    },
  };
}

// ── secret_list ───────────────────────────────────────────────────

interface ListOutput {
  secrets: Array<{ name: string; label: string } & SecretTimes>;
  /** Local time of this call: what `*_relative` is relative to. */
  as_of: string;
}

function createSecretListTool(backend: SecretsBackend): Tool<Record<string, never>, ListOutput> {
  return {
    name: "secret_list",
    description:
      "List stored secret names with labels and timestamps. Never returns " +
      "values. Safe to include in reasoning about which credential to use. " +
      "Names follow the `<service>_<role>` convention.",
    input_schema: {
      type: "object",
      properties: {},
      required: [],
    },
    category: "introspection",
    capability_tags: ["trust_data_read"],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration", "handler"],
    timeout_seconds: 5,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: false,

    toCanonicalSchema() {
      return { name: this.name, description: this.description, input_schema: this.input_schema };
    },

    async handler(unusedInput, context): Promise<ToolResult<ListOutput>> {
      const entries = await backend.list();
      log.debug("secret_list", {
        count: entries.length,
        flow: context?.flow,
        conversationId: context?.conversation?.id,
      });
      const now = new Date();
      return {
        success: true,
        content: {
          secrets: entries.map((e) => ({
            name: e.name,
            label: e.label,
            ...secretTimes(e, now),
          })),
          as_of: asOf(now),
        },
      };
    },
  };
}

// ── secret_set ────────────────────────────────────────────────────

interface SetInput {
  name: string;
  value: string;
  label?: string;
}
interface SetOutput {
  name: string;
  stored: boolean;
}

function createSecretSetTool(backend: SecretsBackend): Tool<SetInput, SetOutput> {
  return {
    name: "secret_set",
    description:
      "Store or update an agent-level secret. Conversation-only — not " +
      "available in task iterations or handlers where the operator isn't " +
      "watching. `label` is a short human-readable description that appears " +
      "in `secret_list` output and audit logs; pass an empty string to skip.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "snake_case secret name." },
        value: { type: "string", description: "The secret value." },
        label: { type: "string", description: "Human-readable description (optional)." },
      },
      required: ["name", "value"],
    },
    category: "introspection",
    capability_tags: ["trust_data_propose"],
    required_scopes: ["chat"],
    available_in: ["conversation"],
    timeout_seconds: 5,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: false,

    toCanonicalSchema() {
      return { name: this.name, description: this.description, input_schema: this.input_schema };
    },

    async handler(input: SetInput, context): Promise<ToolResult<SetOutput>> {
      try {
        validateSecretName(input.name);
      } catch (err) {
        return {
          success: false,
          content: { name: input.name, stored: false },
          error: {
            code: "invalid_name",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
      if (input.value.length === 0) {
        return {
          success: false,
          content: { name: input.name, stored: false },
          error: { code: "empty_value", message: "Empty secret value — refusing to store." },
        };
      }

      const label = input.label ?? "";
      await backend.set(input.name, input.value, label);
      log.info("secret_set", {
        name: input.name,
        flow: context?.flow,
        conversationId: context?.conversation?.id,
      });
      return { success: true, content: { name: input.name, stored: true } };
    },
  };
}

// ── secret_delete ─────────────────────────────────────────────────

interface DeleteInput {
  name: string;
}
interface DeleteOutput {
  name: string;
  deleted: boolean;
}

function createSecretDeleteTool(backend: SecretsBackend): Tool<DeleteInput, DeleteOutput> {
  return {
    name: "secret_delete",
    description:
      "Delete a stored secret. Conversation-only — not available in task " +
      "iterations or handlers. Returns deleted:true on success, deleted:false " +
      "when no secret with that name existed (delete is idempotent).",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "snake_case secret name." },
      },
      required: ["name"],
    },
    category: "introspection",
    capability_tags: ["trust_data_propose"],
    required_scopes: ["chat"],
    available_in: ["conversation"],
    timeout_seconds: 5,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: false,

    toCanonicalSchema() {
      return { name: this.name, description: this.description, input_schema: this.input_schema };
    },

    async handler(input: DeleteInput, context): Promise<ToolResult<DeleteOutput>> {
      try {
        validateSecretName(input.name);
      } catch (err) {
        return {
          success: false,
          content: { name: input.name, deleted: false },
          error: {
            code: "invalid_name",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
      const deleted = await backend.delete(input.name);
      log.info("secret_delete", {
        name: input.name,
        deleted,
        flow: context?.flow,
        conversationId: context?.conversation?.id,
      });
      return { success: true, content: { name: input.name, deleted } };
    },
  };
}

// ── Factory ───────────────────────────────────────────────────────

/**
 * Build the full set of secret tools for a given backend. Call at
 * tool-registry construction time; hand each tool to `registry.register`.
 * When the backend is null (secrets not configured) the registry
 * simply doesn't get these tools — they're absent rather than
 * degraded.
 */
export function createSecretTools(
  backend: SecretsBackend,
): [
  Tool<GetInput, GetOutput>,
  Tool<Record<string, never>, ListOutput>,
  Tool<SetInput, SetOutput>,
  Tool<DeleteInput, DeleteOutput>,
] {
  return [
    createSecretGetTool(backend),
    createSecretListTool(backend),
    createSecretSetTool(backend),
    createSecretDeleteTool(backend),
  ];
}
