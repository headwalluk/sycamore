/**
 * Surface-agnostic slash-command dispatcher.
 *
 * Given a parsed Intent and a DispatchContext, runs the underlying
 * backend logic (DB queries, LLM calls for dream / auto-title, etc.)
 * and returns a structured Result. The caller (the socket server)
 * decides how to render the Result.
 *
 * Per-surface concerns (allow-list, output shaping)
 * live in their own modules. The dispatcher only executes commands
 * it knows how to run and returns an ErrorResult for anything
 * surface-local (capture, quit) that shouldn't have reached it.
 *
 * Added in M26.1. Wired into the socket server by M26.6.
 */

import type { Knex } from "knex";
import { log } from "../../lib/log.js";
import { resolveAlias, type AliasMap } from "../../providers/aliases.js";
import { getProvider } from "../../providers/base.js";
import { estimateConversationTokens } from "../../memory/token-estimator.js";
import {
  finalizeConversation,
  hasUnconsolidatedTurns,
  type ConsolidationConfig,
} from "../../memory/consolidation-executor.js";
import { runDream, type DreamConfig, type DreamSafetyDeps } from "../../memory/dream-executor.js";
import { applyManualTitle, generateAndApplyTitle, type AutoTitleConfig } from "../auto-title.js";
import {
  createConversation,
  findMostRecentConversationByOrigin,
  CONVERSATION_ORIGIN,
} from "../turn-manager.js";
import type {
  DreamResult,
  ErrorResult,
  HelpResult,
  InfoResult,
  Intent,
  ModelsResult,
  NewResult,
  ParkResult,
  RenameResult,
  Result,
  SetModelResult,
  ShowModelResult,
  Surface,
} from "./types.js";

// ── Context ────────────────────────────────────────────────────────

/**
 * Everything the dispatcher needs to execute any intent. Built by the
 * caller from whatever deps it already has (e.g. the socket server
 * assembles it from `ChatSocketDeps`).
 */
export interface DispatchContext {
  db: Knex;
  aliases: AliasMap;
  strategyName: string;

  /** Which surface is invoking the dispatcher. Affects `/help` and fallbacks only. */
  surface: Surface;
  /** Principal owning the current conversation. Required for ownership filters. */
  principalId: string;
  /**
   * Whether the caller is the operator. Self-scoped commands (`/new`,
   * `/model`, `/rename`, `/info`, …) are available to any trusted contact,
   * but `/dream` runs GLOBAL memory consolidation for the whole agent, so it
   * stays operator-only. On the socket that means the peer's login is in
   * `[chat] operators`.
   */
  isOperator: boolean;
  /**
   * The conversation this command targets. Null when no conversation
   * is active yet — some intents (`/info`, `/models`) tolerate that;
   * others (`/set_model`, `/rename`) error out.
   */
  conversationId: string | null;

  /** Placeholder title for a fresh conversation. */
  conversationPlaceholderTitle: string;
  /** Default model alias applied to a freshly-minted conversation. */
  defaultModelAlias: string;

  /** For `/info` token-over-threshold display + `/new` and `/park` drains. */
  consolidationConfig: ConsolidationConfig;
  /** For `/rename` when the operator omits a title. */
  autoTitleConfig: AutoTitleConfig;

  /** For `/dream`. All four paths are absolute. */
  shortTermDir: string;
  longTermDir: string;
  coreMemoryPath: string;
  addressBookDir: string;
  /**
   * Optional path for the dream mutex lockfile. Threaded into
   * `runDream` so a manual `/dream` slash command and a periodic
   * timer-driven dream don't race each other on `core.md` / bio
   * writes. When absent (e.g. tests) the executor skips the gate.
   */
  dreamLockfilePath?: string;
  /** Vault and operator files for the dream's change sweep (M56). Absent in tests. */
  dreamSafety?: DreamSafetyDeps;
  dreamConfig: DreamConfig;

  /** Locale chain used by `/info`. Mirrors ChatSocketDeps / resolveLocale. */
  defaultLocale: string;
  globalLocale: string | undefined;
  hostLocale: string | undefined;

  /**
   * Per-surface list of command names allowed under this adapter.
   * Used only by the `/help` handler to render a surface-appropriate
   * command list — the allow-list itself is enforced by the adapter
   * before the intent reaches the dispatcher (see M26.2).
   */
  helpCommands: Array<{ name: string; usage: string; description: string }>;

  /**
   * Optional hook fired just before a multi-second finalize LLM call
   * during `/new` or `/park`. The socket server uses this to emit a
   * `finalizing` message so the CLI renders "wrapping up…" instead of
   * appearing to hang. Callers that can't stream intermediate status
   * can omit the callback; the user just waits for the final result.
   */
  onFinalizing?: (conversationId: string) => void;
}

// ── Dispatcher ─────────────────────────────────────────────────────

/**
 * Run an intent and return a structured Result. Surface-local intents
 * (`capture`, `quit`) return an ErrorResult if they reach the
 * dispatcher — the adapter should have filtered them out earlier.
 */
export async function dispatchIntent(intent: Intent, ctx: DispatchContext): Promise<Result> {
  switch (intent.kind) {
    case "info":
      return dispatchInfo(ctx);
    case "new":
      return dispatchNew(ctx);
    case "park":
      return dispatchPark(ctx);
    case "dream":
      if (!ctx.isOperator) {
        return errorResult(
          "The /dream command is operator-only — it runs global memory consolidation for the whole agent.",
        );
      }
      return dispatchDream(ctx);
    case "models":
      return dispatchModels(ctx);
    case "show_model":
      return dispatchShowModel(ctx);
    case "set_model":
      return dispatchSetModel(intent.model, ctx);
    case "rename":
      return dispatchRename(intent.title, ctx);
    case "help":
      return dispatchHelp(ctx);

    // Surface-local — should have been handled by the adapter.
    case "capture":
    case "quit":
      return errorResult(`Command /${intent.kind} is handled at the surface, not the dispatcher.`);

    case "unknown":
      return errorResult(`Unknown command: /${intent.cmd}`);
    case "invalid":
      return errorResult(intent.reason);
  }
}

// ── Individual handlers ────────────────────────────────────────────

async function dispatchInfo(ctx: DispatchContext): Promise<InfoResult> {
  const localeInfo = (conversationLocale: string | null) =>
    resolveLocaleFromChain(conversationLocale, ctx);

  if (!ctx.conversationId) {
    const info = localeInfo(null);
    return {
      kind: "info",
      conversation_id: null,
      conversation_title: null,
      model_alias: null,
      model_resolved: null,
      turn_count: 0,
      estimated_tokens: 0,
      consolidation_watermark: 0,
      consolidation_threshold: ctx.consolidationConfig.thresholdTokens,
      locale: info.locale,
      locale_source: info.source,
    };
  }

  const conversation = await ctx.db("conversations").where("id", ctx.conversationId).first();
  const alias = (conversation?.model_alias as string | undefined) ?? ctx.defaultModelAlias;

  let resolved: string;
  try {
    const r = resolveAlias(alias, ctx.aliases);
    resolved = `${r.target.provider}/${r.target.model}`;
  } catch (error) {
    log.debug("dispatch: not an alias, showing it as given", { alias, error });
    resolved = alias;
  }

  const turnCount = await ctx
    .db("turns")
    .where("conversation_id", ctx.conversationId)
    .whereNotNull("completed_at")
    .count("* as count")
    .first();

  const stateRow = await ctx
    .db("memory_strategy_state")
    .where("strategy_name", ctx.strategyName)
    .where("scope_kind", "conversation")
    .where("scope_id", ctx.conversationId)
    .first();
  const watermark = stateRow
    ? ((JSON.parse(stateRow.state as string).consolidation_watermark as number) ?? 0)
    : 0;

  const estimate = await estimateConversationTokens(ctx.db, ctx.conversationId, watermark);

  const info = localeInfo((conversation?.locale as string | null) ?? null);
  return {
    kind: "info",
    conversation_id: ctx.conversationId,
    conversation_title: (conversation?.title as string | null) ?? null,
    model_alias: alias,
    model_resolved: resolved,
    turn_count: Number(turnCount?.count ?? 0),
    estimated_tokens: estimate.totalTokens,
    consolidation_watermark: watermark,
    consolidation_threshold: ctx.consolidationConfig.thresholdTokens,
    locale: info.locale,
    locale_source: info.source,
  };
}

async function dispatchNew(ctx: DispatchContext): Promise<NewResult | ErrorResult> {
  try {
    // Determine the "previous" conversation to finalize. The dispatcher
    // serves the chat socket, so drain the most-recent socket-origin one.
    const recent = await findMostRecentConversationByOrigin(ctx.db, ctx.principalId, [
      CONVERSATION_ORIGIN.socket,
    ]);
    const previousId = (recent?.id as string | undefined) ?? null;

    if (previousId) {
      const hasTail = await hasUnconsolidatedTurns(ctx.db, ctx.strategyName, previousId);
      if (hasTail) {
        ctx.onFinalizing?.(previousId);
        await finalizeConversation(
          {
            db: ctx.db,
            aliases: ctx.aliases,
            shortTermDir: ctx.shortTermDir,
            strategyName: ctx.strategyName,
          },
          ctx.consolidationConfig,
          previousId,
        );
      }
      // Mark the previous conversation as finalized so future inbound
      // messages (on any surface) don't resume it. The conversations
      // table uses `status: "active"` as the resume gate.
      await ctx.db("conversations").where("id", previousId).update({
        status: "finalized",
        updated_at: new Date().toISOString(),
      });
    }

    const newId = await createConversation(ctx.db, {
      principalId: ctx.principalId,
      title: ctx.conversationPlaceholderTitle,
      modelAlias: ctx.defaultModelAlias,
      origin: CONVERSATION_ORIGIN.socket,
    });

    return {
      kind: "new",
      conversation_id: newId,
      finalized_previous: previousId !== null,
      previous_conversation_id: previousId,
    };
  } catch (err) {
    log.error("dispatch /new failed", { error: err });
    return errorResult(
      `New conversation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Park the current conversation: drain everything above the watermark
 * into short-term memory, then leave the thread exactly where it was.
 *
 * The difference from `/new` is deliberate and load-bearing. `/new`
 * drains *and* flips `status` to `finalized`, which drops the thread
 * out of a client's switcher — right when you're moving on, wrong when
 * you're parking something you may come back to. `/park` performs the
 * drain only, so the conversation stays `active` and switchable. What
 * you give up is the live tail: those turns are now in memory rather
 * than in the context window, which is the trade you're making by
 * ending the session.
 *
 * Unlike `/new`, this reports a failed drain as an error rather than
 * shrugging. `finalizeConversation` logs-and-returns on failure, so a
 * `consolidated: false` after `hasUnconsolidatedTurns` said there was
 * work means the LLM call didn't land. The whole point of typing
 * `/park` is being told the content is safely in memory, so "nothing
 * happened" must not render as "nothing to do".
 */
async function dispatchPark(ctx: DispatchContext): Promise<ParkResult | ErrorResult> {
  if (!ctx.conversationId) {
    return errorResult("No conversation selected.");
  }
  const conversationId = ctx.conversationId;

  const conversation = await ctx
    .db("conversations")
    .where("id", conversationId)
    .where("principal_id", ctx.principalId)
    .first("id", "title");
  if (!conversation) {
    return errorResult("Conversation not found.");
  }
  const title = (conversation.title as string | null) ?? null;

  try {
    const hasTail = await hasUnconsolidatedTurns(ctx.db, ctx.strategyName, conversationId);
    if (!hasTail) {
      return {
        kind: "park",
        conversation_id: conversationId,
        conversation_title: title,
        parked: false,
        turns_parked: 0,
      };
    }

    ctx.onFinalizing?.(conversationId);
    const result = await finalizeConversation(
      {
        db: ctx.db,
        aliases: ctx.aliases,
        shortTermDir: ctx.shortTermDir,
        strategyName: ctx.strategyName,
      },
      ctx.consolidationConfig,
      conversationId,
    );

    if (!result.consolidated) {
      return errorResult(
        "Park failed — the conversation still has unconsolidated turns. See the server log for the underlying error, then try again.",
      );
    }

    log.info("dispatch: conversation parked", {
      conversationId,
      surface: ctx.surface,
      turnsParked: result.turnsConsolidated,
      shortTermFile: result.shortTermFile,
    });

    return {
      kind: "park",
      conversation_id: conversationId,
      conversation_title: title,
      parked: true,
      turns_parked: result.turnsConsolidated,
    };
  } catch (err) {
    log.error("dispatch /park failed", { conversationId, error: err });
    return errorResult(`Park failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function dispatchDream(ctx: DispatchContext): Promise<DreamResult> {
  const result = await runDream(
    {
      db: ctx.db,
      aliases: ctx.aliases,
      strategyName: ctx.strategyName,
      shortTermDir: ctx.shortTermDir,
      longTermDir: ctx.longTermDir,
      coreMemoryPath: ctx.coreMemoryPath,
      addressBookDir: ctx.addressBookDir,
      lockfilePath: ctx.dreamLockfilePath,
      ...ctx.dreamSafety,
    },
    ctx.dreamConfig,
  );
  return {
    kind: "dream",
    dreamed: result.dreamed,
    files_processed: result.filesProcessed,
    long_term_updated: result.longTermUpdated,
    core_updated: result.coreUpdated,
    bio_updates: result.bioUpdates,
    headlines_regenerated: result.headlinesRegenerated,
    duration_ms: result.durationMs,
    lock_held: result.lockHeld,
  };
}

async function dispatchModels(ctx: DispatchContext): Promise<ModelsResult> {
  const aliases: Array<{ name: string; target: string }> = [];
  for (const [name, entry] of Object.entries(ctx.aliases)) {
    try {
      const resolved = resolveAlias(name, ctx.aliases);
      aliases.push({ name, target: `${resolved.target.provider}/${resolved.target.model}` });
    } catch (error) {
      log.debug("dispatch: alias doesn't resolve, listing its raw target", { name, error });
      const raw = typeof entry === "string" ? entry : entry.model;
      aliases.push({ name, target: raw });
    }
  }

  // Current alias for the conversation the adapter is pointing at.
  let current: string | null = null;
  if (ctx.conversationId) {
    const conv = await ctx.db("conversations").where("id", ctx.conversationId).first("model_alias");
    current = (conv?.model_alias as string | undefined) ?? null;
  }
  return { kind: "models", aliases, current };
}

async function dispatchShowModel(ctx: DispatchContext): Promise<ShowModelResult> {
  if (!ctx.conversationId) {
    return { kind: "show_model", conversation_id: null, alias: null, resolved: null };
  }
  const conv = await ctx.db("conversations").where("id", ctx.conversationId).first("model_alias");
  const alias = (conv?.model_alias as string | undefined) ?? null;
  let resolved: string | null = null;
  if (alias) {
    try {
      const r = resolveAlias(alias, ctx.aliases);
      resolved = `${r.target.provider}/${r.target.model}`;
    } catch (error) {
      log.debug("dispatch: not an alias, showing it as given", { alias, error });
      resolved = alias;
    }
  }
  return { kind: "show_model", conversation_id: ctx.conversationId, alias, resolved };
}

async function dispatchSetModel(
  model: string,
  ctx: DispatchContext,
): Promise<SetModelResult | ErrorResult> {
  // Validate: must be either a known alias or a direct "provider/model".
  try {
    resolveAlias(model, ctx.aliases);
  } catch (error) {
    log.debug("dispatch: not an alias, checking for provider/model", { model, error });
    if (!model.includes("/")) {
      return errorResult(
        `Unknown model or alias: "${model}". Use /models to see available options.`,
      );
    }
    const providerName = model.slice(0, model.indexOf("/"));
    if (!getProvider(providerName)) {
      return errorResult(`Provider "${providerName}" is not configured.`);
    }
  }

  if (!ctx.conversationId) {
    return errorResult("No active conversation to set model on.");
  }

  await ctx.db("conversations").where("id", ctx.conversationId).update({
    model_alias: model,
    updated_at: new Date().toISOString(),
  });

  let resolved: string;
  try {
    const r = resolveAlias(model, ctx.aliases);
    resolved = `${r.target.provider}/${r.target.model}`;
  } catch (error) {
    log.debug("dispatch: not an alias, using it as a direct target", { model, error });
    resolved = model;
  }

  log.info("dispatch: model switched", {
    conversationId: ctx.conversationId,
    surface: ctx.surface,
    model,
    resolved,
  });

  return { kind: "set_model", conversation_id: ctx.conversationId, model, resolved };
}

async function dispatchRename(
  title: string | undefined,
  ctx: DispatchContext,
): Promise<RenameResult | ErrorResult> {
  if (!ctx.conversationId) {
    return errorResult("No conversation selected.");
  }
  const owned = await ctx
    .db("conversations")
    .where("id", ctx.conversationId)
    .where("principal_id", ctx.principalId)
    .first("id");
  if (!owned) {
    return errorResult("Conversation not found.");
  }

  try {
    let finalTitle: string;
    let source: "manual" | "auto";
    if (title && title.trim().length > 0) {
      await applyManualTitle(ctx.db, ctx.conversationId, title);
      const row = await ctx.db("conversations").where("id", ctx.conversationId).first("title");
      finalTitle = (row?.title as string | undefined) ?? title.trim();
      source = "manual";
    } else {
      finalTitle = await generateAndApplyTitle(
        { db: ctx.db, aliases: ctx.aliases },
        ctx.autoTitleConfig,
        ctx.conversationId,
      );
      source = "auto";
    }
    return {
      kind: "rename",
      conversation_id: ctx.conversationId,
      title: finalTitle,
      source,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`Rename failed: ${msg}`);
  }
}

function dispatchHelp(ctx: DispatchContext): HelpResult {
  return {
    kind: "help",
    surface: ctx.surface,
    commands: ctx.helpCommands,
  };
}

// ── Shared helpers ─────────────────────────────────────────────────

/**
 * Walk the locale-resolution chain and report both the effective value
 * and which rung it came from. Mirrors `resolveLocale` in
 * `src/locale/index.ts` but annotates the source so `/info` can show
 * whether the locale is an explicit override or an inherited default.
 */
function resolveLocaleFromChain(
  conversationLocale: string | null,
  ctx: DispatchContext,
): { locale: string; source: "conversation" | "global" | "host" | "fallback" } {
  if (conversationLocale && conversationLocale.trim().length > 0) {
    return { locale: conversationLocale, source: "conversation" };
  }
  if (ctx.globalLocale && ctx.globalLocale.trim().length > 0) {
    return { locale: ctx.globalLocale, source: "global" };
  }
  if (ctx.hostLocale && ctx.hostLocale.trim().length > 0) {
    return { locale: ctx.hostLocale, source: "host" };
  }
  return { locale: ctx.defaultLocale, source: "fallback" };
}

function errorResult(message: string): ErrorResult {
  return { kind: "error", message };
}
