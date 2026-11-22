/**
 * Conversation inspection commands.
 *
 * Read-only commands for browsing conversations and their turn history.
 */

import { Command } from "commander";
import type { Knex } from "knex";
import { table, kv, truncate, localWithRelative, relativeTime, shortId } from "../format.js";
import { resolveDirectories } from "../../directories.js";
import { loadTomlConfig } from "../../config/toml.js";
import { buildAliasMap, resolveAlias } from "../../providers/aliases.js";
import { initProviders } from "../../providers/init.js";
import {
  applyManualTitle,
  generateAndApplyTitle,
  DEFAULT_AUTO_TITLE_CONFIG,
} from "../../chat/auto-title.js";
import { validateBcp47 } from "../../locale/index.js";
import { estimateConversationTokens } from "../../memory/token-estimator.js";
import { getConversationWatermark } from "../../memory/consolidation-executor.js";
import { closeConversation, CLOSE_MEMORY_MODE } from "../../chat/conversation-close.js";

const DEFAULT_STRATEGY_NAME = "standard-2026-04";
const DEFAULT_CONSOLIDATION_THRESHOLD_TOKENS = 8000;

export function registerConversationCommands(program: Command, db: Knex): void {
  const cmd = program.command("conversation").alias("conv").description("Inspect conversations");

  cmd
    .command("list")
    .description("List conversations")
    .option("--principal <id>", "Filter by principal ID")
    .option("--status <status>", "Filter by status")
    .option("--limit <n>", "Limit results", "20")
    .action(async (opts: { principal?: string; status?: string; limit: string }) => {
      let query = db("conversations")
        .join("principals", "conversations.principal_id", "principals.id")
        .select(
          "conversations.id",
          "conversations.title",
          "conversations.status",
          "conversations.model_alias",
          "conversations.updated_at",
          "principals.display_name as principal_name",
        )
        .orderBy("conversations.updated_at", "desc")
        .limit(parseInt(opts.limit, 10));

      if (opts.principal) {
        query = query.where("conversations.principal_id", opts.principal);
      }
      if (opts.status) {
        query = query.where("conversations.status", opts.status);
      }

      const rows = await query;
      if (rows.length === 0) {
        console.log("No conversations found.");
        return;
      }

      // Get turn counts for each conversation.
      const ids = rows.map((r: { id: string }) => r.id);
      const turnCounts = await db("turns")
        .whereIn("conversation_id", ids)
        .groupBy("conversation_id")
        .select("conversation_id")
        .count("* as count");
      const countMap = new Map(
        turnCounts.map((r) => [r.conversation_id as string, r.count as number]),
      );

      const data = rows.map(
        (r: {
          id: string;
          principal_name: string;
          title: string;
          status: string;
          updated_at: string;
        }) => [
          shortId(r.id),
          r.principal_name,
          truncate(r.title, 40),
          String(countMap.get(r.id) ?? 0),
          relativeTime(r.updated_at),
        ],
      );
      console.log(table(["ID", "Principal", "Title", "Turns", "Updated"], data));
    });

  cmd
    .command("show <id>")
    .description("Show conversation details with turn history")
    .option("--turns <n>", "Number of recent turns to show", "10")
    .action(async (id: string, opts: { turns: string }) => {
      // Support both full UUID and short ID prefix.
      const row = await db("conversations")
        .where("conversations.id", "like", `${id}%`)
        .join("principals", "conversations.principal_id", "principals.id")
        .select("conversations.*", "principals.display_name as principal_name")
        .first();

      if (!row) {
        console.error(`Conversation "${id}" not found.`);
        process.exitCode = 1;
        return;
      }

      // Resolve the contact (new in M27) if set. Legacy conversations
      // predating M27.2's backfill may still have contact_id NULL.
      const contactId = row.contact_id as string | null;
      let contactLabel = "(none — pre-M27 conversation)";
      if (contactId) {
        const contact = (await db("contacts").where("id", contactId).first()) as
          { display_name: string; slug: string } | undefined;
        contactLabel = contact
          ? `${contact.display_name} (${contact.slug}, ${shortId(contactId)})`
          : `(orphan — contact_id ${shortId(contactId)} not found)`;
      }

      const gatewayKind = row.gateway_kind as string | null;
      const gatewayPeerId = row.gateway_peer_id as string | null;
      const gatewayLabel =
        gatewayKind && gatewayPeerId ? `${gatewayKind} / ${gatewayPeerId}` : "(native)";

      const pairs: Array<[string, string]> = [
        ["ID", row.id as string],
        ["Principal", `${row.principal_name as string} (${shortId(row.principal_id as string)})`],
        ["Contact", contactLabel],
        ["Title", row.title as string],
        ["Status", row.status as string],
        ["Gateway", gatewayLabel],
        ["Model alias", row.model_alias as string],
        ["Created", localWithRelative(row.created_at as string)],
        ["Updated", localWithRelative(row.updated_at as string)],
      ];
      if (row.locale) {
        pairs.push(["Locale", row.locale as string]);
      }
      console.log(kv(pairs));

      // ── Memory state ──────────────────────────────────────────────
      // Loads the current consolidation threshold from TOML so the
      // operator sees the same percentage the /info command reports.
      const dirs = resolveDirectories();
      const toml = loadTomlConfig(`${dirs.sycamore}/sycamore.toml`);
      const thresholdTokens =
        toml.memory.consolidation?.threshold_tokens ?? DEFAULT_CONSOLIDATION_THRESHOLD_TOKENS;
      const strategyName = toml.memory.strategy ?? DEFAULT_STRATEGY_NAME;

      const watermark = await getConversationWatermark(db, strategyName, row.id as string);
      const estimate = await estimateConversationTokens(db, row.id as string, watermark);

      const stateRow = await db("memory_strategy_state")
        .where("strategy_name", strategyName)
        .where("scope_kind", "conversation")
        .where("scope_id", row.id)
        .first();
      const lastConsolidatedAt = stateRow
        ? ((JSON.parse(stateRow.state as string) as { last_consolidated_at?: string })
            .last_consolidated_at ?? null)
        : null;

      const turnCountRow = (await db("turns")
        .where("conversation_id", row.id)
        .count("* as count")
        .first()) as { count: number } | undefined;
      const turnCount = Number(turnCountRow?.count ?? 0);

      const pct = Math.round((estimate.totalTokens / thresholdTokens) * 100);
      console.log("\nMemory:\n");
      console.log(
        kv([
          ["Turns", String(turnCount)],
          [
            "Est. tokens",
            `~${estimate.totalTokens} / ${thresholdTokens} (${pct}%) over ${estimate.turnCount} live turn(s)`,
          ],
          ["Watermark", String(watermark)],
          [
            "Last consolidated",
            lastConsolidatedAt ? localWithRelative(lastConsolidatedAt) : "(never)",
          ],
          ["Strategy", strategyName],
        ]),
      );

      // Show recent turns.
      const limit = parseInt(opts.turns, 10);
      const turns = await db("turns")
        .where("conversation_id", row.id)
        .orderBy("sequence", "desc")
        .limit(limit);

      if (turns.length === 0) {
        console.log("\n  No turns yet.");
        return;
      }

      console.log(`\nRecent turns (${turns.length}):\n`);

      // Display in chronological order.
      for (const t of turns.reverse()) {
        const blocks = JSON.parse(t.assistant_blocks as string) as Array<{
          type: string;
          text?: string;
        }>;
        const textPreview = blocks
          .filter((b) => b.type === "text" && b.text)
          .map((b) => b.text!)
          .join(" ");

        const usage = t.usage
          ? (JSON.parse(t.usage as string) as { inputTokens?: number; outputTokens?: number })
          : null;
        const usageStr = usage
          ? `${usage.inputTokens ?? "?"}in/${usage.outputTokens ?? "?"}out`
          : "-";

        console.log(
          `  #${t.sequence as number}  ${t.trigger_kind as string}  ${(t.provider_name as string) ?? "-"}/${(t.model as string) ?? "-"}  ${usageStr}  ${relativeTime(t.created_at as string)}`,
        );
        if (textPreview) {
          console.log(`      ${truncate(textPreview, 80)}`);
        }
      }
    });

  cmd
    .command("rename <id> [title...]")
    .description("Rename a conversation. Omit the title to auto-summarise from the opening turns.")
    .action(async (id: string, titleParts: string[] | undefined) => {
      const row = await db("conversations").where("id", "like", `${id}%`).first("id", "title");
      if (!row) {
        console.error(`Conversation "${id}" not found.`);
        process.exitCode = 1;
        return;
      }

      const explicitTitle = (titleParts ?? []).join(" ").trim();

      if (explicitTitle.length > 0) {
        await applyManualTitle(db, row.id as string, explicitTitle);
        const after = await db("conversations").where("id", row.id).first("title");
        console.log(`Renamed to: "${(after?.title as string) ?? explicitTitle}"`);
        return;
      }

      const dirs = resolveDirectories();
      const toml = loadTomlConfig(`${dirs.sycamore}/sycamore.toml`);
      const aliases = buildAliasMap(
        Object.keys(toml.aliases).length > 0 ? toml.aliases : undefined,
      );
      const autoConfig = {
        afterTurns: toml.chat.auto_title_after_turns ?? DEFAULT_AUTO_TITLE_CONFIG.afterTurns,
        modelAlias: toml.chat.auto_title_model ?? DEFAULT_AUTO_TITLE_CONFIG.modelAlias,
      };

      console.log("Generating title from opening turns...");
      const newTitle = await generateAndApplyTitle({ db, aliases }, autoConfig, row.id as string);
      console.log(`Renamed to: "${newTitle}"`);
    });

  cmd
    .command("locale <id> [locale]")
    .description(
      "Set or clear a conversation's locale (BCP-47, e.g. en-GB, fr-FR). " +
        "Omit the locale argument to clear (inherit from global/host).",
    )
    .action(async (id: string, rawLocale: string | undefined) => {
      const row = await db("conversations").where("id", "like", `${id}%`).first("id", "locale");
      if (!row) {
        console.error(`Conversation "${id}" not found.`);
        process.exitCode = 1;
        return;
      }
      if (rawLocale === undefined) {
        await db("conversations")
          .where("id", row.id)
          .update({ locale: null, updated_at: new Date().toISOString() });
        console.log(`Cleared locale for ${shortId(row.id as string)}.`);
        return;
      }
      let canonical: string;
      try {
        canonical = validateBcp47(rawLocale, "locale");
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
      await db("conversations")
        .where("id", row.id)
        .update({ locale: canonical, updated_at: new Date().toISOString() });
      console.log(`Set locale for ${shortId(row.id as string)} to ${canonical}.`);
    });

  cmd
    .command("set-model <id> <alias>")
    .description(
      "Set a conversation's model alias (e.g. default, fast, chat). Non-operator " +
        "contacts can switch their own model with /model, but this lets you set it " +
        "for any conversation from the host.",
    )
    .action(async (id: string, alias: string) => {
      const row = await db("conversations")
        .where("id", "like", `${id}%`)
        .first("id", "model_alias");
      if (!row) {
        console.error(`Conversation "${id}" not found.`);
        process.exitCode = 1;
        return;
      }

      const dirs = resolveDirectories();
      const toml = loadTomlConfig(`${dirs.sycamore}/sycamore.toml`);
      const aliases = buildAliasMap(
        Object.keys(toml.aliases).length > 0 ? toml.aliases : undefined,
      );
      try {
        resolveAlias(alias, aliases);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }

      await db("conversations")
        .where("id", row.id)
        .update({ model_alias: alias, updated_at: new Date().toISOString() });
      console.log(
        `Set model alias for ${shortId(row.id as string)} to "${alias}" ` +
          `(was "${row.model_alias as string}").`,
      );
    });

  cmd
    .command("close <id>")
    .description(
      "Finalize a conversation: drain its unconsolidated tail into short-term " +
        "memory and mark it closed so it won't resume. The next inbound message " +
        "from the same peer starts a fresh conversation.",
    )
    .option(
      "--discard-memory",
      "Keep the unconsolidated tail out of memory instead of draining it. " +
        "Turns already in memory are unaffected.",
    )
    .action(async (id: string, opts: { discardMemory?: boolean }) => {
      const row = await db("conversations").where("id", "like", `${id}%`).first("id", "status");
      if (!row) {
        console.error(`Conversation "${id}" not found.`);
        process.exitCode = 1;
        return;
      }
      const conversationId = row.id as string;
      const memory = opts.discardMemory ? CLOSE_MEMORY_MODE.discard : CLOSE_MEMORY_MODE.fold;

      const dirs = resolveDirectories();
      const toml = loadTomlConfig(`${dirs.sycamore}/sycamore.toml`);
      // The fold makes a consolidation LLM call, so providers must be
      // registered (mirrors `sycamore memory` / `sycamore model`).
      initProviders(toml.providers);
      const aliases = buildAliasMap(
        Object.keys(toml.aliases).length > 0 ? toml.aliases : undefined,
      );
      const strategyName = toml.memory.strategy ?? DEFAULT_STRATEGY_NAME;
      const shortTermDir = `${dirs.memory}/short-term`;
      const consolidationConfig = {
        modelAlias: toml.memory.consolidation?.model_alias ?? "fast",
        temperature: toml.memory.consolidation?.temperature ?? 0.2,
        thresholdTokens:
          toml.memory.consolidation?.threshold_tokens ?? DEFAULT_CONSOLIDATION_THRESHOLD_TOKENS,
        thresholdPct: toml.memory.consolidation?.threshold_pct,
        targetPct: toml.memory.consolidation?.target_pct ?? 40,
        minKeepTurns: toml.memory.consolidation?.min_keep_turns ?? 8,
        maxTokens: 4096,
      };

      try {
        const result = await closeConversation(
          { db, aliases, shortTermDir, strategyName },
          consolidationConfig,
          conversationId,
          {
            memory,
            onFolding: () =>
              console.log("Finalizing (draining the conversation tail into short-term memory)..."),
          },
        );
        if (result.shortTermFile) {
          console.log(`Drained ${result.turnsFolded} turn(s) → ${result.shortTermFile}`);
        }
        if (result.turnsDiscarded > 0) {
          console.log(`Discarded ${result.turnsDiscarded} turn(s); they won't reach memory.`);
        }
        if (result.wasAlreadyFinalized) {
          console.log(`Conversation ${shortId(conversationId)} was already finalized.`);
          return;
        }
        console.log(`Closed conversation ${shortId(conversationId)}.`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });
}
