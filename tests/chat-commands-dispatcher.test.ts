/**
 * Integration tests for the shared slash-command dispatcher (M26.1).
 *
 * Exercises each intent's handler against an in-memory SQLite DB with
 * real migrations applied. LLM-calling intents (dream, auto-rename)
 * are covered via a stub provider so no live API calls are needed.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { dispatchIntent, type DispatchContext } from "../src/chat/commands/dispatcher.js";
import type { Intent } from "../src/chat/commands/types.js";
import { ensureSelfContact } from "../src/contacts/self-contact.js";
import { createConversation } from "../src/chat/turn-manager.js";
import {
  clearProviders,
  registerProvider,
  ModelProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { createTestDb, insertPrincipal, insertTurn } from "./helpers/db.js";

// ── Stub provider for dream + auto-rename ────────────────────────

class StubProvider extends ModelProvider {
  readonly name = "stub";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };
  async send(unusedRequest: CanonicalRequest): Promise<CanonicalResponse> {
    return {
      content: [{ type: "text", text: "Generated Title" }],
      stopReason: "end_turn",
      usage: { inputTokens: 5, outputTokens: 5 },
      model: "stub-model",
      provider: "stub",
    };
  }
}

// ── Context builder ──────────────────────────────────────────────

function makeContext(db: Knex, overrides: Partial<DispatchContext> = {}): DispatchContext {
  const scratchRoot = mkdtempSync(join(tmpdir(), "sycamore-dispatcher-test-"));
  return {
    db,
    aliases: {
      default: "stub/stub-model",
      fast: "stub/stub-fast",
    },
    strategyName: "standard-2026-04",
    surface: "cli",
    principalId: "unset",
    isOperator: true,
    conversationId: null,
    conversationPlaceholderTitle: "New conversation",
    defaultModelAlias: "default",
    consolidationConfig: {
      modelAlias: "fast",
      temperature: 0.2,
      thresholdTokens: 8000,
      targetPct: 40,
      minKeepTurns: 8,
      maxTokens: 4096,
    },
    autoTitleConfig: {
      afterTurns: 6,
      modelAlias: "fast",
    },
    shortTermDir: join(scratchRoot, "short-term"),
    longTermDir: join(scratchRoot, "long-term"),
    coreMemoryPath: join(scratchRoot, "core.md"),
    addressBookDir: join(scratchRoot, "address-book"),
    dreamConfig: { modelAlias: "fast", temperature: 0.2, maxTokens: 4096 },
    defaultLocale: "en-GB",
    globalLocale: undefined,
    hostLocale: undefined,
    helpCommands: [{ name: "info", usage: "/info", description: "Show conversation info" }],
    ...overrides,
  };
}

// ── Suite ────────────────────────────────────────────────────────

describe("dispatchIntent", () => {
  let db: Knex;
  let principalId: string;
  let contactId: string;
  let scratchDirs: string[] = [];

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db, { display_name: "Tester" });
    const contact = await ensureSelfContact(db, { id: principalId, display_name: "Tester" });
    contactId = contact.id;
    clearProviders();
    registerProvider(new StubProvider());
  });

  afterEach(async () => {
    for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
    scratchDirs = [];
    clearProviders();
    await db.destroy();
  });

  // ── /info ──────────────────────────────────────────────────────

  it("info: returns empty shape when no conversation is active", async () => {
    const result = await dispatchIntent({ kind: "info" }, makeContext(db, { principalId }));
    expect(result.kind).toBe("info");
    if (result.kind === "info") {
      expect(result.conversation_id).toBeNull();
      expect(result.turn_count).toBe(0);
      expect(result.estimated_tokens).toBe(0);
      expect(result.consolidation_threshold).toBe(8000);
      expect(result.locale_source).toBe("fallback");
    }
  });

  it("info: returns conversation details when active", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "Test convo",
      modelAlias: "default",
      origin: "socket",
    });
    await insertTurn(db, convId, 1, { completed_at: new Date().toISOString() });

    const result = await dispatchIntent(
      { kind: "info" },
      makeContext(db, { principalId, conversationId: convId }),
    );
    expect(result.kind).toBe("info");
    if (result.kind === "info") {
      expect(result.conversation_id).toBe(convId);
      expect(result.conversation_title).toBe("Test convo");
      expect(result.model_alias).toBe("default");
      expect(result.model_resolved).toBe("stub/stub-model");
      expect(result.turn_count).toBe(1);
    }
  });

  it("info: reports the operator-chosen locale when set on the conversation", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "Locale convo",
      modelAlias: "default",
      origin: "socket",
    });
    await db("conversations").where("id", convId).update({ locale: "fr-FR" });

    const result = await dispatchIntent(
      { kind: "info" },
      makeContext(db, { principalId, conversationId: convId }),
    );
    if (result.kind === "info") {
      expect(result.locale).toBe("fr-FR");
      expect(result.locale_source).toBe("conversation");
    }
  });

  // ── /models ────────────────────────────────────────────────────

  it("models: lists configured aliases and reports current on active conversation", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "T",
      modelAlias: "fast",
      origin: "socket",
    });
    const result = await dispatchIntent(
      { kind: "models" },
      makeContext(db, { principalId, conversationId: convId }),
    );
    expect(result.kind).toBe("models");
    if (result.kind === "models") {
      expect(result.aliases.map((a) => a.name).sort()).toEqual(["default", "fast"]);
      expect(result.current).toBe("fast");
    }
  });

  it("models: current=null when no conversation is active", async () => {
    const result = await dispatchIntent({ kind: "models" }, makeContext(db, { principalId }));
    if (result.kind === "models") expect(result.current).toBeNull();
  });

  // ── /model (show) and /set_model ───────────────────────────────

  it("show_model: returns the active conversation's alias + resolved target", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "T",
      modelAlias: "fast",
      origin: "socket",
    });
    const result = await dispatchIntent(
      { kind: "show_model" },
      makeContext(db, { principalId, conversationId: convId }),
    );
    expect(result.kind).toBe("show_model");
    if (result.kind === "show_model") {
      expect(result.alias).toBe("fast");
      expect(result.resolved).toBe("stub/stub-fast");
    }
  });

  it("show_model: nulls when no conversation is active", async () => {
    const result = await dispatchIntent({ kind: "show_model" }, makeContext(db, { principalId }));
    if (result.kind === "show_model") {
      expect(result.conversation_id).toBeNull();
      expect(result.alias).toBeNull();
    }
  });

  it("set_model: updates the conversation's model_alias to a known alias", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "T",
      modelAlias: "default",
      origin: "socket",
    });
    const result = await dispatchIntent(
      { kind: "set_model", model: "fast" },
      makeContext(db, { principalId, conversationId: convId }),
    );
    expect(result.kind).toBe("set_model");
    if (result.kind === "set_model") {
      expect(result.model).toBe("fast");
      expect(result.resolved).toBe("stub/stub-fast");
    }
    const row = await db("conversations").where("id", convId).first();
    expect(row.model_alias).toBe("fast");
  });

  it("set_model: rejects unknown alias", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "T",
      modelAlias: "default",
      origin: "socket",
    });
    const result = await dispatchIntent(
      { kind: "set_model", model: "nonsense" },
      makeContext(db, { principalId, conversationId: convId }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toMatch(/Unknown model or alias/);
    }
  });

  it("set_model: errors when no conversation is active", async () => {
    const result = await dispatchIntent(
      { kind: "set_model", model: "fast" },
      makeContext(db, { principalId }),
    );
    expect(result.kind).toBe("error");
  });

  // ── /new ────────────────────────────────────────────────────────

  it("new: creates a fresh native conversation with no prior to finalize", async () => {
    const result = await dispatchIntent({ kind: "new" }, makeContext(db, { principalId }));
    expect(result.kind).toBe("new");
    if (result.kind === "new") {
      expect(result.finalized_previous).toBe(false);
      expect(result.previous_conversation_id).toBeNull();
      const row = await db("conversations").where("id", result.conversation_id).first();
      expect(row.gateway_kind).toBeNull();
      expect(row.contact_id).toBe(contactId);
    }
  });

  it("new: finalizes the previous native conversation and creates a new one", async () => {
    const prevId = await createConversation(db, {
      principalId,
      title: "Prior",
      modelAlias: "default",
      origin: "socket",
    });
    // No unconsolidated turns → finalize is skipped but status still flips.
    const result = await dispatchIntent({ kind: "new" }, makeContext(db, { principalId }));
    if (result.kind === "new") {
      expect(result.previous_conversation_id).toBe(prevId);
      const prev = await db("conversations").where("id", prevId).first();
      expect(prev.status).toBe("finalized");
      expect(result.conversation_id).not.toBe(prevId);
    }
  });

  // ── /park ───────────────────────────────────────────────────────

  it("park: drains the live tail into short-term memory and advances the watermark", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "WordPress Weekly",
      modelAlias: "default",
      origin: "socket",
    });
    await insertTurn(db, convId, 1, { completed_at: new Date().toISOString() });
    await insertTurn(db, convId, 2, { completed_at: new Date().toISOString() });

    const result = await dispatchIntent(
      { kind: "park" },
      makeContext(db, { principalId, conversationId: convId }),
    );

    expect(result.kind).toBe("park");
    if (result.kind === "park") {
      expect(result.parked).toBe(true);
      expect(result.turns_parked).toBe(2);
      expect(result.conversation_title).toBe("WordPress Weekly");
    }

    const state = await db("memory_strategy_state")
      .where("strategy_name", "standard-2026-04")
      .where("scope_kind", "conversation")
      .where("scope_id", convId)
      .first();
    expect(JSON.parse(state.state).consolidation_watermark).toBe(2);
  });

  it("park: leaves the conversation active so it stays in the switcher", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "Parked but open",
      modelAlias: "default",
      origin: "socket",
    });
    await insertTurn(db, convId, 1, { completed_at: new Date().toISOString() });

    await dispatchIntent(
      { kind: "park" },
      makeContext(db, { principalId, conversationId: convId }),
    );

    // The whole point of /park over /new: the drain happens, the close
    // does not. `status: "active"` is what keeps a conversation in
    // `listConversationsForContact`.
    const row = await db("conversations").where("id", convId).first();
    expect(row.status).toBe("active");
  });

  it("park: reports a no-op when nothing sits above the watermark", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "Nothing to do",
      modelAlias: "default",
      origin: "socket",
    });

    const result = await dispatchIntent(
      { kind: "park" },
      makeContext(db, { principalId, conversationId: convId }),
    );

    expect(result.kind).toBe("park");
    if (result.kind === "park") {
      expect(result.parked).toBe(false);
      expect(result.turns_parked).toBe(0);
    }
  });

  it("park: surfaces a failed drain as an error rather than a silent no-op", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "Drain will fail",
      modelAlias: "default",
      origin: "socket",
    });
    await insertTurn(db, convId, 1, { completed_at: new Date().toISOString() });

    // finalizeConversation logs-and-returns on failure. With no provider
    // registered the drain cannot land, and the operator must be told —
    // "nothing happened" must never render as "nothing to do".
    clearProviders();

    const result = await dispatchIntent(
      { kind: "park" },
      makeContext(db, { principalId, conversationId: convId }),
    );

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toMatch(/still has unconsolidated turns/);
    }

    const state = await db("memory_strategy_state")
      .where("scope_kind", "conversation")
      .where("scope_id", convId)
      .first();
    expect(state).toBeUndefined();
  });

  it("park: errors when no conversation is selected", async () => {
    const result = await dispatchIntent({ kind: "park" }, makeContext(db, { principalId }));
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toMatch(/No conversation selected/);
    }
  });

  it("park: refuses a conversation owned by another principal", async () => {
    const otherPrincipal = await insertPrincipal(db, { display_name: "Someone else" });
    const convId = await createConversation(db, {
      principalId: otherPrincipal,
      title: "Not yours",
      modelAlias: "default",
      origin: "socket",
    });
    await insertTurn(db, convId, 1, { completed_at: new Date().toISOString() });

    const result = await dispatchIntent(
      { kind: "park" },
      makeContext(db, { principalId, conversationId: convId }),
    );

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toMatch(/Conversation not found/);
    }
  });

  // ── /rename ─────────────────────────────────────────────────────

  it("rename: applies a manual title", async () => {
    const convId = await createConversation(db, {
      principalId,
      title: "Original",
      modelAlias: "default",
      origin: "socket",
    });
    const result = await dispatchIntent(
      { kind: "rename", title: "Explicit new title" },
      makeContext(db, { principalId, conversationId: convId }),
    );
    expect(result.kind).toBe("rename");
    if (result.kind === "rename") {
      expect(result.title).toBe("Explicit new title");
      expect(result.source).toBe("manual");
    }
  });

  it("rename: errors when no conversation is selected", async () => {
    const result = await dispatchIntent(
      { kind: "rename", title: "x" },
      makeContext(db, { principalId }),
    );
    expect(result.kind).toBe("error");
  });

  it("rename: rejects a conversation owned by someone else", async () => {
    const otherId = await insertPrincipal(db, { display_name: "Other" });
    const convId = await createConversation(db, {
      principalId: otherId,
      title: "Not mine",
      modelAlias: "default",
      origin: "socket",
    });
    const result = await dispatchIntent(
      { kind: "rename", title: "x" },
      makeContext(db, { principalId, conversationId: convId }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toMatch(/not found/);
    }
  });

  // ── /help ───────────────────────────────────────────────────────

  it("help: echoes the context's allow-list as surface-scoped commands", async () => {
    const ctx = makeContext(db, {
      principalId,
      surface: "cli",
      helpCommands: [
        { name: "info", usage: "/info", description: "Show conversation info" },
        { name: "model", usage: "/model [alias]", description: "Show or set model" },
      ],
    });
    const result = await dispatchIntent({ kind: "help" }, ctx);
    expect(result.kind).toBe("help");
    if (result.kind === "help") {
      expect(result.surface).toBe("cli");
      expect(result.commands.map((c) => c.name)).toEqual(["info", "model"]);
    }
  });

  // ── Operator-only gate ─────────────────────────────────────────

  it("dream: refuses when the caller is not the operator", async () => {
    const result = await dispatchIntent(
      { kind: "dream" },
      makeContext(db, { principalId, isOperator: false }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toMatch(/operator-only/);
    }
  });

  // ── Surface-local fall-through ─────────────────────────────────

  it("capture: returns an error telling the surface to handle it", async () => {
    const result = await dispatchIntent(
      { kind: "capture", action: "on" },
      makeContext(db, { principalId }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toMatch(/handled at the surface/);
    }
  });

  it("quit: returns an error telling the surface to handle it", async () => {
    const result = await dispatchIntent({ kind: "quit" }, makeContext(db, { principalId }));
    expect(result.kind).toBe("error");
  });

  // ── Parser error variants ─────────────────────────────────────

  it("unknown intent → error result", async () => {
    const result = await dispatchIntent(
      { kind: "unknown", cmd: "foo" } as Intent,
      makeContext(db, { principalId }),
    );
    expect(result.kind).toBe("error");
  });

  it("invalid intent → error result carrying the parser's reason", async () => {
    const result = await dispatchIntent(
      { kind: "invalid", cmd: "capture", reason: "Usage: /capture [on|off]" } as Intent,
      makeContext(db, { principalId }),
    );
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("Usage: /capture");
    }
  });
});
