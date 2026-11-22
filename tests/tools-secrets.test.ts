import { describe, it, expect, beforeEach } from "vitest";
import { createSecretTools } from "../src/tools/secrets/index.js";
import { InMemorySecretsBackend } from "../src/secrets/in-memory-backend.js";
import type { ToolContext } from "../src/tools/types.js";

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    env: "development",
    flow: "conversation",
    ...overrides,
  };
}

describe("secret tools", () => {
  let backend: InMemorySecretsBackend;
  let tools: ReturnType<typeof createSecretTools>;

  beforeEach(() => {
    backend = new InMemorySecretsBackend();
    tools = createSecretTools(backend);
  });

  // ── Factory shape ───────────────────────────────────────────────

  it("factory produces four tools with the expected names", () => {
    expect(tools.map((t) => t.name)).toEqual([
      "secret_get",
      "secret_list",
      "secret_set",
      "secret_delete",
    ]);
  });

  it("secret_set and secret_delete are conversation-only", () => {
    const [, , setTool, deleteTool] = tools;
    expect(setTool.available_in).toEqual(["conversation"]);
    expect(deleteTool.available_in).toEqual(["conversation"]);
  });

  it("secret_get and secret_list are available in every request flow", () => {
    const [getTool, listTool] = tools;
    expect(getTool.available_in).toContain("conversation");
    expect(getTool.available_in).toContain("task_iteration");
    expect(getTool.available_in).toContain("handler");
    expect(listTool.available_in).toContain("conversation");
    expect(listTool.available_in).toContain("task_iteration");
    expect(listTool.available_in).toContain("handler");
  });

  // ── secret_get ──────────────────────────────────────────────────

  it("secret_get never returns the value, only metadata and how to inject it", async () => {
    await backend.set("vulnz_password", "hunter2", "vulnz.net WP");
    const [getTool] = tools;
    const result = await getTool.handler({ name: "vulnz_password" }, makeContext());
    expect(result.success).toBe(true);
    expect(result.content.label).toBe("vulnz.net WP");
    expect(JSON.stringify(result)).not.toContain("hunter2");
    expect(result.content.how_to_use).toContain('secrets: { "VULNZ_PASSWORD": "vulnz_password" }');
  });

  it("secret_get returns not_found error when the secret doesn't exist", async () => {
    const [getTool] = tools;
    const result = await getTool.handler({ name: "never_set" }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("not_found");
  });

  it("secret_get rejects invalid names with invalid_name error", async () => {
    const [getTool] = tools;
    const result = await getTool.handler({ name: "../etc/passwd" }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("invalid_name");
  });

  // ── secret_list ─────────────────────────────────────────────────

  it("secret_list returns empty when nothing is stored", async () => {
    const [, listTool] = tools;
    const result = await listTool.handler({}, makeContext());
    expect(result.success).toBe(true);
    expect(result.content.secrets).toEqual([]);
  });

  it("secret_list returns all stored secrets sorted by name, no values", async () => {
    await backend.set("zulu", "zv", "z-label");
    await backend.set("alpha", "av", "a-label");
    const [, listTool] = tools;

    const result = await listTool.handler({}, makeContext());
    expect(result.success).toBe(true);
    expect(result.content.secrets.map((s) => s.name)).toEqual(["alpha", "zulu"]);
    for (const entry of result.content.secrets) {
      expect(entry).not.toHaveProperty("value");
    }
  });

  it("secret_list and secret_get give timestamps in local and relative form (M58)", async () => {
    await backend.set("alpha", "av", "a-label");
    const [getTool, listTool] = tools;

    const listed = await listTool.handler({}, makeContext());
    const [entry] = listed.content.secrets;
    expect(entry.created_local).toMatch(/^[A-Z][a-z]{2} \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/);
    expect(entry.created_relative).toBe("just now");
    expect(entry.updated_relative).toBe("just now");
    expect(listed.content.as_of).toBeTruthy();

    const got = await getTool.handler({ name: "alpha" }, makeContext());
    expect(got.content.updated_local).toBe(entry.updated_local);
    expect(got.content.created_relative).toBe("just now");
    expect(got.content.as_of).toBeTruthy();
  });

  // ── secret_set ──────────────────────────────────────────────────

  it("secret_set stores a new secret with the given label", async () => {
    const [, , setTool] = tools;
    const result = await setTool.handler(
      { name: "brave_search_key", value: "BSA123", label: "Brave Search API key" },
      makeContext(),
    );
    expect(result.success).toBe(true);
    expect(result.content.stored).toBe(true);

    const stored = await backend.get("brave_search_key");
    expect(stored).not.toBeNull();
    expect(stored!.value).toBe("BSA123");
    expect(stored!.label).toBe("Brave Search API key");
  });

  it("secret_set treats missing label as empty string", async () => {
    const [, , setTool] = tools;
    await setTool.handler({ name: "k", value: "v" }, makeContext());
    const stored = await backend.get("k");
    expect(stored!.label).toBe("");
  });

  it("secret_set refuses an empty value", async () => {
    const [, , setTool] = tools;
    const result = await setTool.handler({ name: "k", value: "" }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("empty_value");
    expect(await backend.get("k")).toBeNull();
  });

  it("secret_set rejects invalid names", async () => {
    const [, , setTool] = tools;
    const result = await setTool.handler({ name: "Not-A-Valid_Name", value: "v" }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("invalid_name");
  });

  // ── secret_delete ───────────────────────────────────────────────

  it("secret_delete removes an existing secret, returns deleted:true", async () => {
    await backend.set("k", "v", "l");
    const [, , , deleteTool] = tools;
    const result = await deleteTool.handler({ name: "k" }, makeContext());
    expect(result.success).toBe(true);
    expect(result.content.deleted).toBe(true);
    expect(await backend.get("k")).toBeNull();
  });

  it("secret_delete is idempotent — returns deleted:false when name doesn't exist", async () => {
    const [, , , deleteTool] = tools;
    const result = await deleteTool.handler({ name: "never_set" }, makeContext());
    expect(result.success).toBe(true);
    expect(result.content.deleted).toBe(false);
  });

  it("secret_delete rejects invalid names", async () => {
    const [, , , deleteTool] = tools;
    const result = await deleteTool.handler({ name: "../etc" }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("invalid_name");
  });

  // ── Schema sanity ───────────────────────────────────────────────

  it("canonical schemas round-trip the name + description + input_schema", () => {
    for (const tool of tools) {
      const schema = tool.toCanonicalSchema();
      expect(schema.name).toBe(tool.name);
      expect(schema.description).toBe(tool.description);
      expect(schema.input_schema).toBe(tool.input_schema);
    }
  });

  it("each tool carries trust_data capability tag(s)", () => {
    const [getTool, listTool, setTool, deleteTool] = tools;
    expect(getTool.capability_tags).toContain("trust_data_read");
    expect(listTool.capability_tags).toContain("trust_data_read");
    expect(setTool.capability_tags).toContain("trust_data_propose");
    expect(deleteTool.capability_tags).toContain("trust_data_propose");
  });
});
