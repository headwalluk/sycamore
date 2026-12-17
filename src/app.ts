import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config/index.js";
import { loadTomlConfig, parseModelOverrides } from "./config/toml.js";
import { db } from "./db/index.js";
import {
  runMigrations,
  resolveOperatorPrincipal,
  recoverInflightTurns,
  recoverInflightTriggers,
  recoverRunningPrograms,
} from "./db/bootstrap.js";
import { reopenInterruptedForms } from "./forms/store.js";
import { resolveDirectories, ENSURE_EXIST, applyLegacyProjectsAlias } from "./directories.js";
import { syncBundledDocs } from "./docs-sync.js";
import { log } from "./lib/log.js";
import { describeUnfinishedSoul } from "./lib/soul-placeholders.js";
import { provision } from "./provision.js";
import { buildServer } from "./http/server.js";
import { eventsRoute } from "./http/routes/events.js";
import {
  renderStartupSummary,
  type ToolSummaryEntry,
  type AliasSummaryEntry,
} from "./lib/startup-summary.js";
import { scanHelpers } from "./helpers/index.js";
import { buildDreamSafetyDeps } from "./memory/dream-executor.js";
import { registerStrategy, resolveStrategy } from "./memory/manager.js";
import { createStandardStrategy } from "./memory/strategies/standard-2026-04/strategy.js";
import { buildAliasMap } from "./providers/aliases.js";
import { initProviders } from "./providers/init.js";
import { initSecretsBackend } from "./secrets/init.js";
import { RedactingSecretsBackend } from "./secrets/redacting-backend.js";
import { toolResultRedactor } from "./lib/secret-redactor.js";
import type { SecretsBackend } from "./secrets/backend.js";
import { initModelCatalogue } from "./providers/catalogue.js";
import { DEFAULT_AUTO_TITLE_CONFIG } from "./chat/auto-title.js";
import { validateAliases, formatAliasValidationIssue } from "./providers/alias-validation.js";
import { Scheduler } from "./scheduler/index.js";
import { ChatSocketServer, type SocketUploads } from "./socket/server.js";
import {
  prepareAttachmentStore,
  pruneExpiredAttachments,
  type AttachmentPaths,
  type AttachmentPolicy,
} from "./attachments/store.js";
import { prepareUploadDirs } from "./uploads/arrival.js";
import { assertScannerReady } from "./uploads/scanner.js";
import { DEFAULT_SWEEP_CONFIG } from "./chat/compression-sweep.js";
import { DEFAULT_MAX_TOOL_ROUNDS } from "./chat/dispatch.js";
import { resolveChatSocketPath } from "./socket/path.js";
import { preflightChatSocket } from "./socket/preflight.js";
import { claimSocketPath } from "./socket/claim.js";
import { ConversationGate } from "./chat/conversation-gate.js";
import { WorkTracker } from "./lib/work-tracker.js";
import { buildToolSafetyResolver, type ToolSafetyResolver } from "./tools/safety.js";
import { DEFAULT_SCHEDULER_CONFIG, type SchedulerConfig } from "./scheduler/types.js";
import { ToolRegistry } from "./tools/registry.js";
import { calculateTool } from "./tools/calculate.js";
import { dateTimeTool } from "./tools/date-time.js";
import { networkInfoTool } from "./tools/network-info.js";
import { createDirectoriesTool } from "./tools/directories.js";
import { packageInfoTool } from "./tools/package-info.js";
import { randomTool } from "./tools/random.js";
import { serviceStatusTool } from "./tools/service-status.js";
import { createShellExecTool } from "./tools/shell-exec/tool.js";
import { ensureShellOutputDir } from "./tools/shell-exec/output-buffer.js";
import { parseShellExecOutputConfig } from "./tools/shell-exec/config.js";
import {
  ATTACHMENT_LIMITS,
  CAPTURE_DEFAULTS,
  DAYDREAM_DEFAULTS,
  MEMORY_DEFAULTS,
  MILLIS_PER_SECOND,
  PROJECT,
  SHELL_OUTPUT_DEFAULTS,
} from "./constants.js";
import { hostTimezone } from "./daydream/window.js";
import { loadAgentProfile } from "./profile/index.js";
import { MEMORY_CATALOG, type LongTermCatalogConfig } from "./memory/long-term-catalog.js";
import { createCatalogReadTool } from "./tools/catalog-read/tool.js";
import { createFormOpenTool, type FormOpenToolDeps } from "./tools/form-open/tool.js";
import { fileReadTool } from "./tools/file-read/tool.js";
import { fileListTool } from "./tools/file-list.js";
import { fileWriteTool } from "./tools/file-write/tool.js";
import { buildWebFetchTool } from "./tools/web-fetch/config.js";
import { buildWebSearchTool } from "./tools/web-search/config.js";
import { createSecretTools } from "./tools/secrets/index.js";
import { createContactSearchTool } from "./tools/contact-search.js";
import { createContactShowTool } from "./tools/contact-show.js";
import { createContactNoteAddTool } from "./tools/contact-note-add/tool.js";
import { createNoteToSelfTool } from "./tools/note-to-self/tool.js";
import { createChatAttachTool } from "./tools/chat-attach/tool.js";
import { createBackupSearchTool } from "./tools/backup-search/tool.js";
import { createBackupRestoreTool } from "./tools/backup-restore/tool.js";
import { createBackupCreateTool } from "./tools/backup-create/tool.js";
import { buildMirrorDeps } from "./backup/index.js";
import { isMonologueConversation } from "./monologue/conversation.js";
import { HARD_FALLBACK_LOCALE } from "./locale/index.js";
import { PROGRAM_MANAGEMENT_TOOLS } from "./programs/management-tools.js";
import { buildBlockedNotifier } from "./programs/blocked-notifier.js";
import type { DirectoryHintInputs } from "./lib/directory-hints.js";
import { ActivityTracker } from "./activity/tracker.js";
import { attachHookEmitter } from "./activity/hook-emitter.js";
import { attachMqttPublisher } from "./activity/mqtt-publisher.js";
import { connectMqtt, type MqttConnection } from "./mqtt/client.js";
import { homedir, userInfo } from "node:os";
import { realpath } from "node:fs/promises";
import type { SycamoreDirectories } from "./directories.js";
import type { TomlSchedulerConfig } from "./config/toml.js";
import type { Knex } from "knex";
import type { AliasMap } from "./providers/aliases.js";
import type { CanonicalToolDef } from "./providers/types.js";
import { McpManager } from "./mcp/index.js";

const DEFAULT_MAX_TOKENS = 4096;

function buildSchedulerConfig(toml: TomlSchedulerConfig): SchedulerConfig {
  return {
    fallbackTickSeconds: toml.fallback_tick_seconds ?? DEFAULT_SCHEDULER_CONFIG.fallbackTickSeconds,
    maxConcurrentRuns: toml.max_concurrent_runs ?? DEFAULT_SCHEDULER_CONFIG.maxConcurrentRuns,
    candidateBudgetPerTick:
      toml.candidate_budget_per_tick ?? DEFAULT_SCHEDULER_CONFIG.candidateBudgetPerTick,
    shutdownGraceSeconds:
      toml.shutdown_grace_seconds ?? DEFAULT_SCHEDULER_CONFIG.shutdownGraceSeconds,
    triggerRetryLimit: toml.trigger_retry_limit ?? DEFAULT_SCHEDULER_CONFIG.triggerRetryLimit,
    triggerRetryBackoffSeconds:
      toml.trigger_retry_backoff_seconds ?? DEFAULT_SCHEDULER_CONFIG.triggerRetryBackoffSeconds,
  };
}

function buildToolRegistry(
  tomlEnabled: string[] | undefined,
  tomlWebFetch: unknown,
  tomlWebSearch: unknown,
  tomlShellExec: unknown,
  defaultLocale: string,
  safetyResolver: ToolSafetyResolver,
  db: Knex,
  addressBookDir: string,
  aliases: AliasMap,
  contactNoteAddRegenModelAlias: string,
  directories: SycamoreDirectories,
  secretsBackend?: SecretsBackend | null,
  helpersRoot?: string,
  attachments?: Attachments,
  forms?: FormOpenToolDeps,
): ToolRegistry {
  const registry = new ToolRegistry(config.env, safetyResolver);
  registry.register(calculateTool);
  registry.register(dateTimeTool);
  registry.register(networkInfoTool);
  registry.register(packageInfoTool);
  registry.register(randomTool);
  registry.register(serviceStatusTool);
  registry.register(createDirectoriesTool(directories));
  // Bounded shell_exec output (M47): gate the owner-private buffer dir at
  // startup (fail loud on unfixable perms), then wire the parsed thresholds in.
  const shellOutputDir = resolve(directories.data, SHELL_OUTPUT_DEFAULTS.SUBDIR);
  ensureShellOutputDir(shellOutputDir);
  const shellExecOutput = parseShellExecOutputConfig(tomlShellExec);
  registry.register(
    createShellExecTool({
      ...(secretsBackend && { secretsBackend }),
      ...(helpersRoot && { helpersRoot }),
      outputBuffer: { dir: shellOutputDir, ...shellExecOutput },
    }),
  );
  registry.register(fileReadTool);
  registry.register(fileListTool);
  registry.register(fileWriteTool);
  registry.register(buildWebFetchTool(tomlWebFetch, defaultLocale));

  // Address-book read/write tools. The two read tools are always
  // registered (operator opt-in via [tools] enabled is the gate for
  // making them visible to the agent). The write tool is also always
  // registered but only mutates the bio markdown — never the
  // trust-mapping data — and NULLs the cached headline so the next
  // roster build JIT-regenerates. See `src/tools/contact-note-add/safety.md`.
  // catalog_read (M49): always enabled, because the long-term memory block
  // tells the model to use it. Read-only and confined to Sycamore's own
  // memory catalog. See src/tools/catalog-read/.
  registry.registerAlwaysEnabled(
    createCatalogReadTool({
      catalogs: { [MEMORY_CATALOG]: `${directories.memory}/long-term` },
      db,
    }),
  );
  // note_to_self (M50): only when the inner monologue is on. The [monologue]
  // switch is the operator's opt-in, so the tool is always enabled then; with
  // no monologue to read them, notes would pile up unread. Not read-only, but
  // it writes only to the self_notes queue. See src/tools/note-to-self/.
  if (config.monologue.enabled) {
    registry.registerAlwaysEnabled(
      createNoteToSelfTool({
        db,
        limits: {
          noteMaxTokens: config.monologue.noteMaxTokens,
          notesPerConversationPerDay: config.monologue.notesPerConversationPerDay,
          maxPendingNotes: config.monologue.maxPendingNotes,
        },
        isMonologueConversation,
      }),
    );
  }
  // chat_attach (M59): only when [attachments] enabled. That switch is the
  // operator's opt-in, so the tool is always enabled then. The tool itself
  // refuses outside a socket chat turn. See src/tools/chat-attach/.
  if (attachments !== undefined) {
    registry.registerAlwaysEnabled(
      createChatAttachTool({ db, policy: attachments.policy, paths: attachments.paths }),
    );
  }
  // form_open: only when [forms] enabled, the operator's opt-in. A chat turn
  // offers it only when the client said it can show forms (see
  // src/socket/server.ts), and the tool refuses anywhere else.
  if (forms !== undefined) {
    registry.registerAlwaysEnabled(createFormOpenTool(forms));
  }
  // Backup tools (M52): only when [backup] dir is set. That setting is the
  // operator's opt-in, so the tools are then always enabled: search and
  // single-file restore from the mirror, confined to the workspace dirs, and
  // taking a mirror or full backup. See src/backup/agent-access.ts.
  if (config.backup !== undefined) {
    const backupToolDeps = {
      config: config.backup,
      mirrorDeps: buildMirrorDeps(config.db),
      agentUser: userInfo().username,
    };
    registry.registerAlwaysEnabled(createBackupSearchTool(backupToolDeps));
    registry.registerAlwaysEnabled(createBackupRestoreTool(backupToolDeps));
    registry.registerAlwaysEnabled(createBackupCreateTool(backupToolDeps));
  }
  registry.register(createContactSearchTool({ db }));
  registry.register(createContactShowTool({ db, addressBookDir }));
  registry.register(
    createContactNoteAddTool({
      db,
      addressBookDir,
      aliases,
      regenModelAlias: contactNoteAddRegenModelAlias,
    }),
  );

  // web_search: only build when the operator has configured a backend.
  // Unlike web_fetch (which has a zero-config native backend), every
  // web_search backend requires an API key or endpoint, so we skip
  // registration entirely when the section is absent. The brave
  // api_key flows from `[tools.web_search.brave].api_key` directly
  // through `parseWebSearchConfig` — no apiKeys plumbing needed.
  if (tomlWebSearch !== undefined) {
    registry.register(buildWebSearchTool(tomlWebSearch, defaultLocale, {}));
  }

  // Secret tools (M20.5): only when the operator has configured a
  // secrets backend. When secretsBackend is null, the four tools
  // (secret_get / secret_list / secret_set / secret_delete) are
  // simply absent from the registry — the LLM won't see them at all.
  // secret_set and secret_delete carry `available_in: ["conversation"]`,
  // so flow-filtering keeps them out of task iterations and handlers
  // even when the backend is present.
  if (secretsBackend) {
    for (const tool of createSecretTools(secretsBackend)) {
      registry.register(tool);
    }
  }

  // Program management tools (M46) — the unified successor to the cron_* /
  // task_* management tools, which were retired at the decommission flip.
  // program_create / pause / resume / cancel are control tools;
  // program_list / program_show are read-only introspection.
  for (const tool of PROGRAM_MANAGEMENT_TOOLS) {
    registry.register(tool);
  }

  // TOML [tools].enabled takes precedence; fall back to TOOLS_ENABLED env var.
  const enabled = tomlEnabled ?? config.tools.enabled;
  if (enabled.length > 0) {
    registry.enable(enabled);
  }
  return registry;
}

function initMemory(
  directories: SycamoreDirectories,
  deps: {
    db: Knex;
    aliases: AliasMap;
    compressionModelAlias: string;
    longTerm: LongTermCatalogConfig;
  },
): void {
  const standard = createStandardStrategy(
    {
      soul: `${directories.sycamore}/SOUL.md`,
      safety: `${directories.sycamore}/SAFETY.md`,
      core: `${directories.memory}/core.md`,
      longTerm: `${directories.memory}/long-term`,
      shortTerm: `${directories.memory}/short-term`,
    },
    {
      db: deps.db,
      aliases: deps.aliases,
      compression: { modelAlias: deps.compressionModelAlias },
      longTerm: deps.longTerm,
    },
  );
  registerStrategy(standard);
}

/**
 * Inbound files (M55). When `[uploads]` is on, check the virus scanner (a
 * missing one stops startup) and prepare the private staging and
 * quarantine directories. `undefined` when uploads are off.
 */
async function prepareUploads(
  directories: SycamoreDirectories,
  agentName: string,
): Promise<SocketUploads | undefined> {
  if (!config.uploads.enabled) return undefined;

  const scanner = config.uploads.scan === "off" ? undefined : { kind: config.uploads.scan };
  if (scanner === undefined) {
    log.warn('uploads: virus scanning is off ([uploads] scan = "off"); files are saved unscanned');
  } else {
    await assertScannerReady(scanner);
  }

  const { staging, quarantine } = await prepareUploadDirs(directories.data);
  log.info("uploads: enabled", {
    maxBytes: config.uploads.maxBytes,
    scan: config.uploads.scan,
    downloads: directories.downloads,
  });
  return {
    policy: {
      maxBytes: config.uploads.maxBytes,
      extensions: config.uploads.extensions,
      scanner,
      agentName,
    },
    paths: { staging, quarantine, downloads: directories.downloads },
    reminderHours: config.uploads.reminderHours,
    reminderMaxMessages: config.uploads.reminderMaxMessages,
  };
}

interface Attachments {
  policy: AttachmentPolicy;
  paths: AttachmentPaths;
}

/**
 * Outbound files in chat (M59). When `[attachments]` is on, create the store
 * under the data directory, work out the protected directories nothing may
 * be attached from, and prune expired copies. `undefined` when off.
 */
async function prepareAttachments(
  db: Knex,
  directories: SycamoreDirectories,
): Promise<Attachments | undefined> {
  if (!config.attachments.enabled) return undefined;

  const store = await prepareAttachmentStore(directories.data);
  // Both the configured and the real path of each, so neither a symlinked
  // data directory nor a symlink into one gets past the check.
  const protectedCandidates = [directories.sycamore, directories.data, join(homedir(), ".ssh")];
  const protectedDirs = new Set<string>();
  for (const dir of protectedCandidates) {
    protectedDirs.add(dir);
    if (existsSync(dir)) protectedDirs.add(await realpath(dir));
  }

  await pruneExpiredAttachments(db, store);
  log.info("attachments: enabled", {
    maxBytes: config.attachments.maxBytes,
    retentionDays: config.attachments.retentionDays,
    store,
  });
  return {
    policy: {
      maxBytes: config.attachments.maxBytes,
      extensions: config.attachments.extensions,
      retentionDays: config.attachments.retentionDays,
      maxPerConversation: config.attachments.maxPerConversation,
    },
    paths: { store, protectedDirs: [...protectedDirs] },
  };
}

async function main(): Promise<void> {
  // Load structured config from sycamore.toml (if present).
  const preliminaryDirs = resolveDirectories();
  const tomlPath = `${preliminaryDirs.sycamore}/sycamore.toml`;
  const toml = loadTomlConfig(tomlPath);

  // Resolve directories with any TOML overrides applied. The deprecated
  // `[tasks].workspace_root` is bridged onto `[directories].projects` with a
  // visible warning for one migration window — never a silent fallback.
  const { overrides: directoryOverrides, usedLegacy: usedLegacyProjects } =
    applyLegacyProjectsAlias(toml.directories, toml.tasks.workspace_root);
  if (usedLegacyProjects) {
    log.warn("[tasks].workspace_root is deprecated — use [directories].projects", {
      value: toml.tasks.workspace_root,
    });
  }
  const directories = resolveDirectories(directoryOverrides);

  // Ensure Sycamore-specific directories exist.
  for (const key of ENSURE_EXIST) {
    mkdirSync(directories[key], { recursive: true });
  }

  // Mirror the bundled docs into the XDG docs dir so the agent's
  // self-documentation TOC block (M45) tracks the installed version. Upgrades
  // reinstall + restart without re-running `sycamore init`, so startup is where
  // this belongs. Best-effort — a failure just means no docs TOC this boot.
  syncBundledDocs(directories.docs);

  // Pre-build the directory-hint inputs once. Threaded through the
  // request builders alongside `helpersRoot` so every flow (chat,
  // task iterations, handlers) gets the same "where things go on
  // this host" hint block. See `src/lib/directory-hints.ts`.
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  // A checkout has a .git beside src/ and dist/; the npm package doesn't.
  const isSourceCheckout = existsSync(join(projectRoot, ".git"));
  const directoryHints: DirectoryHintInputs = {
    projects: directories.projects,
    documents: directories.documents,
    pictures: directories.pictures,
    downloads: directories.downloads,
    music: directories.music,
    videos: directories.videos,
    sycamore: directories.sycamore,
    docs: directories.docs,
    sycamoreVersion: PROJECT.VERSION,
    sourceCheckout: isSourceCheckout ? projectRoot : undefined,
  };

  // First-run provisioning: copy stock SOUL.md, memory templates, and avatar.
  provision({
    templatesDir: resolve(projectRoot, "templates"),
    assetsDir: resolve(projectRoot, "assets"),
    memoryDir: directories.memory,
    sycamoreDir: directories.sycamore,
  });

  // A seeded SOUL.md is easy to forget: Zee ran on the stock template for
  // five months. Say so at every start until the operator finishes it.
  const soulPath = join(directories.sycamore, "SOUL.md");
  const soulTemplatePath = resolve(projectRoot, "templates", "SOUL.md");
  if (existsSync(soulPath) && existsSync(soulTemplatePath)) {
    const unfinished = describeUnfinishedSoul(
      readFileSync(soulPath, "utf-8"),
      readFileSync(soulTemplatePath, "utf-8"),
    );
    if (unfinished) {
      log.warn(`SOUL.md isn't finished: ${unfinished}. The agent reads its examples as fact`, {
        path: soulPath,
        fix: "sycamore doctor",
      });
    }
  }

  // Database bootstrap: auto-migrate in dev, ensure a principal exists,
  // and recover any turns left in-flight by a previous crash.
  await runMigrations(db, config.env);

  // Claim the chat socket before recovering anything. Recovery treats
  // every in-flight turn, trigger and program as abandoned, which is
  // only true when no other daemon for this agent is running; a live
  // daemon answers on the socket, and claimSocketPath refuses to start.
  // See src/socket/path.ts for the resolution order ([chat].socket_path
  // TOML override > prod default /var/sycamore/<user>.sock > dev default
  // ${projectRoot}/var/<user>.sock).
  const agentUser = userInfo().username;
  const socketPath = resolveChatSocketPath({
    explicit: toml.chat.socket_path,
    nodeEnv: config.env,
    projectRoot: process.cwd(),
    agentUser,
  });
  if (config.env === "production") {
    preflightChatSocket({ socketPath, effectiveGids: process.getgroups?.() ?? [] });
  } else {
    mkdirSync(dirname(socketPath), { recursive: true });
  }
  await claimSocketPath(socketPath);

  await recoverInflightTurns(db);
  await recoverInflightTriggers(db);
  await recoverRunningPrograms(db);
  const reopenedForms = await reopenInterruptedForms(db);
  if (reopenedForms > 0) {
    log.warn("reopened forms whose answers were being saved at the last exit", { reopenedForms });
  }
  const principalId = await resolveOperatorPrincipal(db, config.env);

  // Register LLM providers and build alias map.
  const { summary: providerSummary, providers: registeredProviders } = initProviders(
    toml.providers,
  );
  const aliasMap = buildAliasMap(Object.keys(toml.aliases).length > 0 ? toml.aliases : undefined);

  // Build the model catalogue (M28.3) and validate every alias against
  // it (M28.5). Errors block startup; warnings ("couldn't reach this
  // provider to verify") are logged but tolerated — network issues
  // shouldn't prevent the daemon from booting against a working config.
  const catalogue = initModelCatalogue({
    providers: registeredProviders,
    aliasMap,
    operatorOverrides: parseModelOverrides(toml.providers),
    cachePath: `${directories.data}/model-cache.json`,
  });
  const aliasIssues = await validateAliases(aliasMap, catalogue);
  const aliasErrors = aliasIssues.filter((issue) => issue.severity === "error");
  const aliasWarnings = aliasIssues.filter((issue) => issue.severity === "warning");
  for (const warning of aliasWarnings) log.warn(formatAliasValidationIssue(warning));
  if (aliasErrors.length > 0) {
    for (const issue of aliasErrors) log.error(formatAliasValidationIssue(issue));
    throw new Error(
      `Alias validation failed — ${aliasErrors.length} alias(es) reference ` +
        `unknown providers or models. Fix sycamore.toml and restart.`,
    );
  }

  // Secrets backend (M20.3). backend is null when the operator hasn't
  // configured secrets yet; the tool layer checks for null and simply
  // doesn't register secret tools in that case. `initSecretsBackend`
  // throws on configured-but-broken (wrong passphrase, corrupted file)
  // so misconfiguration surfaces at boot rather than at first use.
  // `status` feeds the startup banner's "Secrets" section so operators
  // always see the current state, whether configured or not.
  const { backend: storeBackend, status: secretsStatus } = await initSecretsBackend({
    tomlSecrets: toml.secrets,
    passphrase: config.secrets.passphrase,
    dataDir: directories.data,
  });
  if (secretsStatus.state === "ready") {
    log.info("secrets backend ready", { path: secretsStatus.path });
  }

  // Tool results are redacted of every known secret value before they're
  // stored or sent: the ones in sycamore.toml, and the store's, which the
  // wrapper keeps in step, syncing before each batch of tool calls.
  for (const secret of config.secrets.inConfig) {
    toolResultRedactor.add(secret.label, ...secret.values);
  }
  const secretsBackend =
    storeBackend && new RedactingSecretsBackend(storeBackend, toolResultRedactor);
  const storeSecretsRedacted = secretsBackend ? await secretsBackend.sync() : 0;
  if (secretsBackend) {
    toolResultRedactor.setRefresher(async () => {
      await secretsBackend.sync();
    });
  }
  log.info("tool results redact known secrets", {
    count: toolResultRedactor.size,
    fromConfig: config.secrets.inConfig.length,
    fromStore: storeSecretsRedacted,
  });

  // One-shot helpers scan at startup (M31.1). Drives the "Helpers"
  // section of the banner — operators see at boot how many helpers
  // were loaded and how many subdirectories were skipped. Per-request
  // scans (via appendHelperBlocks in the flow request-builders) stay
  // read-fresh so operators can drop new helpers in mid-run; the
  // startup scan is purely a banner-population pass and its result
  // is not cached or reused beyond this point. The unknown-fields
  // log fires only here, never per-request, so the operator sees the
  // signal once rather than on every LLM turn.
  const helpersScan = await scanHelpers(directories.helpers);
  if (helpersScan.unknownFields.length > 0) {
    log.info("helpers: detected additional helper meta fields", {
      fields: helpersScan.unknownFields,
      count: helpersScan.unknownFields.length,
      hint: "These pass through harmlessly. Frontmatter keys we don't recognise stay in the SKILL/README body for the agent to read via file_read.",
    });
  }
  const helpersSummary = {
    loaded: helpersScan.helpers.length,
    skipped: helpersScan.skipped.length,
    root: directories.helpers,
    scanDurationMs: helpersScan.durationMs,
  };

  // Register memory strategies (needs db + aliases for compression) and resolve the active one.
  initMemory(directories, {
    db,
    aliases: aliasMap,
    compressionModelAlias: toml.memory.compression?.model_alias ?? "fast",
    longTerm: {
      pinBudgetTokens:
        toml.memory.long_term?.pin_budget_tokens ?? MEMORY_DEFAULTS.LONG_TERM_PIN_BUDGET_TOKENS,
      recentDailiesDays:
        toml.memory.long_term?.recent_dailies_days ?? MEMORY_DEFAULTS.LONG_TERM_RECENT_DAILIES_DAYS,
    },
  });
  const memoryStrategy = resolveStrategy(config.memory.strategy);
  const aliasSummary: AliasSummaryEntry[] = Object.entries(aliasMap)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, entry]) => ({
      name,
      target: typeof entry === "string" ? entry : entry.model,
    }));

  // Resolve the operator's effective global locale (used where no task
  // or conversation override is in play): agent.locale → LANG → en-GB.
  const defaultLocale = toml.agent.locale ?? config.hostLocale ?? HARD_FALLBACK_LOCALE;

  // Per-tool safety resolver. Defaults live beside the tool code
  // (src/tools/<name>/safety.md in dev, dist/tools/<name>/safety.md
  // in a built distribution); operator overrides live under
  // ~/.sycamore/safety/tools/<name>.md and are appended to the
  // default under an "Operator additions" heading. See M25 in the
  // project tracker.
  const toolsDefaultsRoot = fileURLToPath(new URL("./tools", import.meta.url));
  const toolSafetyResolver = buildToolSafetyResolver({
    defaultsRoot: toolsDefaultsRoot,
    overridesRoot: `${directories.sycamore}/safety/tools`,
  });

  // MCP client manager — connects to remote MCP servers and registers their
  // tools live. Declared here so the shutdown closure can stop its
  // health-check timer. Started after the registry is built + enabled.
  let mcpManager: McpManager | null = null;
  // The daily attachment prune (M59), stopped at shutdown.
  let attachmentPruneTimer: NodeJS.Timeout | null = null;

  // Build tool registry and get enabled tool schemas for chat.
  // Consolidation modelAlias is read here too rather than waiting for
  // the consolidationConfig object further down, so the contact tools
  // can take it as a constructor arg without forcing a layout shuffle.
  const consolidationModelAlias = toml.memory.consolidation?.model_alias ?? "fast";
  const attachments = await prepareAttachments(db, directories);
  const formsDeps: FormOpenToolDeps | undefined = config.forms.enabled
    ? {
        expiryMinutes: config.forms.expiryMinutes,
        helpersRoot: directories.helpers,
        hasSecretStore: secretsBackend !== null,
      }
    : undefined;
  const registry = buildToolRegistry(
    toml.tools.enabled,
    toml.tools.web_fetch,
    toml.tools.web_search,
    toml.tools.shell_exec,
    defaultLocale,
    toolSafetyResolver,
    db,
    directories.addressBook,
    aliasMap,
    consolidationModelAlias,
    directories,
    secretsBackend,
    directories.helpers,
    attachments,
    formsDeps,
  );
  // Read the enabled-tool schemas LIVE from the registry on each request,
  // rather than snapshotting once at startup. This is what lets MCP tools that
  // register after startup (a remote server that was down at boot and came up
  // at the first health check) become visible to Flow A without a daemon
  // restart. Flow B already reads the registry live per iteration; tool
  // execution is already live.
  const getEnabledTools = (): CanonicalToolDef[] =>
    registry.getEnabledSchemas().map((schema) => ({
      name: schema.name,
      description: schema.description,
      input_schema: schema.input_schema,
    }));

  // M33.8c: chat-driven image auto-attach allowlist for the chat socket.
  // Empty / undefined disables the feature; image-extension paths in
  // inbound text become plain text. See `src/chat/attach-images.ts`.
  const inboundMediaPaths = toml.gateways.chat?.inbound_media_paths ?? [];

  // Agent profile (M48): what chat-socket clients are told about this
  // agent in `welcome`. Loaded once; an invalid avatar throws here and
  // stops startup rather than quietly disappearing.
  const agentProfile = await loadAgentProfile(
    agentUser,
    config.profile,
    config.uploads.enabled
      ? { max_bytes: config.uploads.maxBytes, extensions: config.uploads.extensions }
      : undefined,
    attachments === undefined ? undefined : { max_bytes: attachments.policy.maxBytes },
    config.forms.enabled ? { expiry_minutes: config.forms.expiryMinutes } : undefined,
  );
  const uploads = await prepareUploads(
    directories,
    agentProfile.agent.display_name ?? agentProfile.agent.name,
  );
  log.info("agent profile loaded", {
    name: agentProfile.agent.name,
    displayName: agentProfile.agent.display_name ?? "(unset)",
    avatar: agentProfile.avatar
      ? `${agentProfile.avatar.mime} ${agentProfile.avatar.width}px ${agentProfile.avatar.bytes.length}B`
      : "(none)",
  });
  // Captures live under the data dir, where the `captures` housekeeping target
  // prunes them. They used to go to a path relative to the working directory
  // (~/var/captures for a systemd service), which nothing pruned.
  const capturesDir = join(directories.data, CAPTURE_DEFAULTS.SUBDIR);
  const legacyCapturesDir = resolve(CAPTURE_DEFAULTS.LEGACY_RELATIVE_DIR);
  if (legacyCapturesDir !== capturesDir && existsSync(legacyCapturesDir)) {
    log.warn("captures now go to the data directory; the old captures directory is unused", {
      oldDir: legacyCapturesDir,
      newDir: capturesDir,
      hint: "delete the old directory once you no longer need its contents",
    });
  }
  const shortTermDir = `${directories.memory}/short-term`;

  // Post-turn maintenance config — shared between the chat socket
  // (ChatSocketServer) and the scheduler (trigger runner) so every
  // Flow A surface runs the same compression/auto-title/consolidation
  // chain. See src/chat/post-turn.ts (M27.5).
  const consolidationConfig = {
    modelAlias: toml.memory.consolidation?.model_alias ?? "fast",
    temperature: toml.memory.consolidation?.temperature ?? 0.2,
    thresholdTokens: toml.memory.consolidation?.threshold_tokens ?? 8000,
    thresholdPct: toml.memory.consolidation?.threshold_pct,
    targetPct: toml.memory.consolidation?.target_pct ?? 40,
    minKeepTurns: toml.memory.consolidation?.min_keep_turns ?? 8,
    maxTokens: 4096,
  };
  const compressionSweepConfig = {
    enabled: toml.memory.compression?.enabled ?? DEFAULT_SWEEP_CONFIG.enabled,
    maxAttempts: DEFAULT_SWEEP_CONFIG.maxAttempts,
    hotBufferSize: toml.memory.compression?.hot_buffer_size ?? DEFAULT_SWEEP_CONFIG.hotBufferSize,
  };
  const autoTitleConfig = {
    afterTurns: toml.chat.auto_title_after_turns ?? DEFAULT_AUTO_TITLE_CONFIG.afterTurns,
    modelAlias: toml.chat.auto_title_model ?? DEFAULT_AUTO_TITLE_CONFIG.modelAlias,
  };

  // Activity signals (M39): one tracker, with whichever consumers are
  // configured. Both are optional — absent config disables that consumer
  // and, if neither is set, the tracker emits to no one (zero cost). The
  // MQTT connection handle is kept so shutdown can close it gracefully.
  const activityTracker = new ActivityTracker();
  let activityMqtt: MqttConnection | null = null;
  if (config.activity.hook) {
    attachHookEmitter(activityTracker, {
      command: config.activity.hook,
      timeoutMs: config.activity.hookTimeoutMs,
    });
  }
  if (config.activity.mqtt.brokerUrl) {
    activityMqtt = connectMqtt({
      brokerUrl: config.activity.mqtt.brokerUrl,
      username: config.activity.mqtt.username,
      password: config.activity.mqtt.password,
    });
    attachMqttPublisher(activityTracker, activityMqtt, {
      topicPrefix: config.activity.mqtt.topicPrefix,
      qos: config.activity.mqtt.qos,
    });
  }

  // One turn at a time per conversation, across the socket and the scheduler.
  const conversationGate = new ConversationGate();
  // Post-turn upkeep from both surfaces, so shutdown can wait for it.
  const backgroundWork = new WorkTracker("post-turn upkeep");
  const chatSocket = new ChatSocketServer(
    socketPath,
    {
      db,
      conversationGate,
      backgroundWork,
      operatorLogins: toml.chat.operators ?? [],
      memoryStrategy,
      aliases: aliasMap,
      getEnabledTools,
      toolRegistry: registry,
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
      principalId,
      activityTracker,
      capturesDir,
      shortTermDir: shortTermDir,
      longTermDir: `${directories.memory}/long-term`,
      coreMemoryPath: `${directories.memory}/core.md`,
      addressBookDir: directories.addressBook,
      dreamLockfilePath: `${directories.data}/dream.lock`,
      dreamSafety: buildDreamSafetyDeps(directories.sycamore, config.vault),
      strategyName: config.memory.strategy,
      maxToolRounds: toml.chat.max_tool_rounds ?? DEFAULT_MAX_TOOL_ROUNDS,
      showProgramConversations: toml.chat.show_program_conversations ?? false,
      showMonologueConversations: toml.chat.show_monologue_conversations ?? false,
      agentProfile,
      consolidationConfig,
      compressionSweepConfig,
      autoTitleConfig,
      catalogue,
      defaultLocale,
      globalLocale: toml.agent.locale,
      hostLocale: config.hostLocale,
      helpersRoot: directories.helpers,
      directoryHints,
      inboundMediaPaths,
      uploads,
      isAttachmentsEnabled: attachments !== undefined,
      ...(config.forms.enabled && {
        forms: {
          expiryMinutes: config.forms.expiryMinutes,
          secretsBackend: secretsBackend ?? null,
          helpersRoot: directories.helpers,
        },
      }),
    },
    toml.chat.socket_group,
  );

  // Build the scheduler.
  const schedulerConfig = buildSchedulerConfig(toml.scheduler);
  // Notify a program's owner when it's auto-blocked (e.g. it hit its tool-round
  // cap): land a notice in their most-recent active conversation.
  const notifyProgramBlocked = buildBlockedNotifier({ db });

  const scheduler = new Scheduler(
    {
      db,
      conversationGate,
      notifyProgramBlocked,
      triggerRunnerDeps: {
        db,
        backgroundWork,
        memoryStrategy,
        aliases: aliasMap,
        getEnabledTools,
        defaultMaxTokens: DEFAULT_MAX_TOKENS,
        principalId,
        toolRegistry: registry,
        activityTracker,
        strategyName: config.memory.strategy,
        helpersRoot: directories.helpers,
        directoryHints,
        addressBookDir: directories.addressBook,
        defaultLocale,
        // Post-turn maintenance config — same objects the chat socket
        // uses so every Flow A surface runs the same pipeline.
        shortTermDir,
        compressionSweepConfig,
        consolidationConfig,
        autoTitleConfig,
        catalogue,
        capture: {
          enabled: toml.capture.triggers === true,
          dir: capturesDir,
        },
      },
      // Programs (M46): scan + run due programs each tick, each in its own
      // conversation on its own model. The unified successor to the old task +
      // cron dispatch branches; shares the trigger runner's services.
      programRunnerDeps: {
        db,
        memoryStrategy,
        aliases: aliasMap,
        getEnabledTools,
        toolRegistry: registry,
        defaultMaxTokens: DEFAULT_MAX_TOKENS,
        strategyName: config.memory.strategy,
        helpersRoot: directories.helpers,
        directoryHints,
        defaultLocale,
        // The inner monologue (M50): monologue programs get the same post-turn
        // pipeline as every chat surface, so the monologue is remembered.
        monologue: {
          enabled: config.monologue.enabled,
          postTurn: {
            db,
            memoryStrategy,
            aliases: aliasMap,
            strategyName: config.memory.strategy,
            shortTermDir,
            compressionSweepConfig,
            consolidationConfig,
            autoTitleConfig,
            catalogue,
          },
        },
      },
      // The daydream timer (M50.1): when the agent has been idle, run one
      // non-urgent `daydream` program. Stays out of the way of the dream and
      // housekeeping by checking their shared lockfile.
      daydream: {
        settings: config.daydream,
        timezone: hostTimezone(),
        activityTracker,
        memoryLockPath: `${directories.data}/dream.lock`,
        memoryLockStaleMs: DAYDREAM_DEFAULTS.MEMORY_LOCK_STALE_MS,
      },
    },
    schedulerConfig,
  );

  const avatarPath = `${directories.sycamore}/avatar.png`;
  // The HTTP listener is off unless `[http] enabled = true`. Chat goes
  // through the socket; HTTP only carries `POST /events` and the status
  // routes, and leaving it off lets several agents share a host without a
  // port each.
  const server = config.http.enabled
    ? await buildServer([eventsRoute({ db })], { avatarPath })
    : undefined;

  try {
    if (server) {
      await server.listen({
        host: config.http.host,
        port: config.http.port,
      });
      log.info("http listening", { host: config.http.host, port: config.http.port });
    } else {
      log.info("http listener disabled", { hint: "set [http] enabled = true to bind it" });
    }

    // Start the scheduler and chat socket after the HTTP listener (if any).
    scheduler.start();
    await chatSocket.start();

    // Connect to any configured remote MCP servers and register their tools.
    // Discovery is bounded + non-fatal: an unreachable server logs a warning
    // and is retried on the health-check interval — it never blocks startup.
    // Started after the registry is built + enabled so it registers via
    // `enableAdditional` rather than racing the startup `enable`. Runs before
    // the startup summary so reachable MCP tools appear in it.
    mcpManager = new McpManager({
      servers: config.mcp.servers,
      registry,
      healthCheckIntervalMs: config.mcp.healthCheckIntervalSeconds * 1000,
      requestTimeoutMs: config.mcp.requestTimeoutSeconds * 1000,
    });
    await mcpManager.start();

    if (config.startupSummary) {
      const allTools = registry.listAll();
      const enabledSet = new Set(registry.getEnabled().map((tool) => tool.name));
      const tools: ToolSummaryEntry[] = allTools.map((tool) => ({
        name: tool.name,
        enabled: enabledSet.has(tool.name),
      }));
      process.stdout.write(
        renderStartupSummary({
          config,
          tools,
          directories,
          memory: {
            strategyName: memoryStrategy.name,
            strategyDescription: memoryStrategy.description,
          },
          providers: providerSummary,
          aliases: aliasSummary,
          secrets: secretsStatus,
          helpers: helpersSummary,
          tomlPath,
          socketPath,
        }),
      );
    }

    // Attachments (M59): the startup prune ran in prepareAttachments; after
    // that, once a day, since a daemon can run for weeks.
    if (attachments !== undefined) {
      const store = attachments.paths.store;
      attachmentPruneTimer = setInterval(() => {
        pruneExpiredAttachments(db, store).catch((err: unknown) => {
          log.error("attachments: daily prune failed", err);
        });
      }, ATTACHMENT_LIMITS.PRUNE_INTERVAL_MS);
      attachmentPruneTimer.unref();
    }

    log.info("sycamore started", { env: config.env, socket: socketPath });
  } catch (err) {
    log.error("server failed to start", err);
    process.exit(1);
  }

  let isShuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (isShuttingDown) {
      log.warn("shutdown already in progress, ignoring signal", { signal });
      return;
    }
    isShuttingDown = true;
    log.info("shutdown signal received", { signal });
    try {
      // Stop the MCP health-check timer first so a re-probe can't race teardown.
      if (mcpManager) {
        mcpManager.stop();
      }
      if (attachmentPruneTimer) {
        clearInterval(attachmentPruneTimer);
      }
      // Stop taking work on both surfaces and let running turns finish
      // within the grace period, then the upkeep they started. Anything
      // still running after that is abandoned; its turn stays in flight
      // and startup recovery marks it interrupted.
      const graceMs = schedulerConfig.shutdownGraceSeconds * MILLIS_PER_SECOND;
      await Promise.all([chatSocket.stop(graceMs), scheduler.stop()]);
      await backgroundWork.drain(graceMs);
      if (activityMqtt) {
        await activityMqtt.close();
      }
      if (server) {
        await server.close();
      }
      await db.destroy();
      log.info("shutdown complete");
      process.exit(0);
    } catch (err) {
      log.error("error during shutdown", err);
      process.exit(1);
    }
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch((err: unknown) => {
  // A startup check that throws before the server's own try block (the
  // socket claim, config, migrations) lands here rather than as an
  // unhandled rejection with Node's default output.
  log.error("sycamore failed to start", err);
  process.exit(1);
});
