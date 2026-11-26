# CLAUDE.md — Conventions and House Style

Repository: public

This file is the rulebook for writing code in the Sycamore repo. It applies to every contributor (human or LLM) and should be read before starting work on any task. The docs in [`docs/`](./docs/) explain what Sycamore does and how to run it; this file explains how we write it.

House style follows Paul's `headwall-node-ts` skill where it applies. This file restates the rules a contributor needs so the repo reads on its own, and records where Sycamore differs (see [Exceptions to the house rules](#exceptions-to-the-house-rules)).

Conventions here take precedence over personal habit. If something in this file feels wrong, **propose a change to the file first**, don't quietly write code that violates it.

---

## Project overview

Sycamore is a self-hosted, always-on AI agent written in TypeScript + Fastify + Knex. One node = one agent = one system user. The OS is the real security boundary; Sycamore deliberately does not reinvent sandboxing.

**Start-of-session reading for any non-trivial task:**

1. [`docs/why-sycamore-exists.md`](./docs/why-sycamore-exists.md) — philosophy. (`README.md` is just the front page.)
2. The `docs/` page(s) for whatever area you're touching (see [`docs/TOC.md`](./docs/TOC.md)).

---

## Configuration

**Rule: no code outside `src/config/*` may touch `process.env` for Sycamore-specific config.** Operator-facing settings live in `~/.sycamore/sycamore.toml`, parsed once by `src/config/index.ts` into a typed `config` object every other module imports.

`process.env` is reserved for OS / Node conventions only — `NODE_ENV`, `LANG`, `HOME`, `USER`, `XDG_*`, `PATH`, `TERM`, etc. If a value is Sycamore-specific (an HTTP port, a provider key, a memory threshold), it goes in TOML. Never in env.

```ts
// ✅ Correct
import { config } from "../config/index.js";
const port = config.http.port;

// ❌ Wrong — scattered env access
const port = Number(process.env.HTTP_PORT ?? "3000");
```

Reasons this matters:

- **One source of truth.** Changing how a config value is parsed or validated is a single-file edit.
- **Type safety.** Consumers of config get real TypeScript types, not always-`string|undefined` env var access.
- **Test overrides.** Tests can mock or swap the config module without intercepting `process.env`.
- **Documentation-by-schema.** Every legitimate setting appears in `src/config/toml.ts` (the schema) and `templates/sycamore-sample.toml` (the operator-facing template). If a key isn't there, it doesn't exist.

**If you need a new config value**: add it to the matching TOML interface in `src/config/toml.ts` (with a parser, a default, and a type), surface it on `SycamoreConfig` in `src/config/index.ts`, document it in `templates/sycamore-sample.toml`, and reference it as `config.section.name` from your code. Never add `process.env.NEW_THING` anywhere else.

**Unknown values fail loudly.** Parsing a TOML value with an unexpected type or out-of-range number must throw at startup, not silently fall back to a default. Misconfiguration is a startup failure, not a runtime surprise.

**Never edit `~/.sycamore/sycamore.toml` directly.** It contains real secrets and is owned by the operator. It is not a source of truth for collaborators (human or LLM), it is not checked into git, and its contents are not your concern. If you need to add, rename, remove, or re-document a config key, edit `templates/sycamore-sample.toml` (the committed template) and the schema in `src/config/toml.ts` — never the operator's live file. Never guess at or infer what the operator's TOML currently contains.

---

## Logging

**Rule: no `console.log` / `console.error` / `console.warn` anywhere in `src/`** outside the CLI. All output goes through the project logger.

**CLI commands** (`src/cli/`) print their output directly: data to stdout; prompts, progress and errors to stderr. They never call `process.exit()` (lint enforces it): set `process.exitCode` and return, or throw a `CliError` (`src/cli/cli-error.ts`) from deep inside a command, so `finally` blocks release locks and close databases.

Import and use:

```ts
import { log } from "../lib/log.js";

log.debug("fetching url", { url });
log.info("server listening", { host, port });
log.warn("provider rate-limited, retrying", { attempt });
log.error("db connection failed", err);
```

### Levels

Four levels, configured via `[log] level` in `sycamore.toml` (default `info`):

| level   | meaning                                                                    | stream |
| ------- | -------------------------------------------------------------------------- | ------ |
| `debug` | fine-grained tracing, dev only                                             | stdout |
| `info`  | normal operational events: server started, request handled, task scheduled | stdout |
| `warn`  | recoverable problems: retries, fallbacks, rate limits                      | stderr |
| `error` | failures worth attention: crashes, provider errors, lost work              | stderr |

`level = "info"` (the default) shows `info`, `warn`, and `error`. `level = "warn"` suppresses `info`. `level = "debug"` shows everything.

### Format

Human-readable, not JSON. One line per entry:

```
2026-04-11 20:30:15.123 BST [INFO ] server listening host="127.0.0.1" port=3000
2026-04-11 20:30:22.456 BST [WARN ] provider rate-limited, retrying attempt=2
2026-04-11 20:30:24.789 BST [ERROR] request failed method="POST" url="/events" error="timeout"
```

Timestamps are local wall-clock time with a timezone abbreviation (e.g. `BST`, `GMT`, `EDT`, `JST`), so operators anywhere read the same clock the rest of the CLI uses. UTC ISO stays the on-disk representation (DB columns, capture files); localisation is strictly at the human-output boundary. Structured context is encoded as `key=value` pairs. Errors get their message plus stack on the next line. The format is for humans reading the terminal; if we ever need machine-parseable logs, that's a separate emitter.

### No silent failures

If code catches an error and continues, **log it**. Every `catch` and `.catch()` uses what it caught: rethrows it, logs it with the context needed to chase it, or tests it for one expected case (`error.code === "ENOENT"`) and rethrows the rest. Empty `catch` blocks are forbidden. Swallowed errors are forbidden. Fallbacks that hide failures are forbidden. The rule is: if something went wrong and the code decided to handle it gracefully, the log must show that "gracefully" is happening.

```ts
// ❌ Wrong — silent fallback
try {
  result = await primaryProvider.fetch(url);
} catch {
  result = await fallbackProvider.fetch(url);
}

// ✅ Right — fallback is visible
try {
  result = await primaryProvider.fetch(url);
} catch (err) {
  log.warn("primary provider failed, falling back", { url, error: err });
  result = await fallbackProvider.fetch(url);
}
```

### Fastify integration

Fastify is configured with `logger: false` and its request/response logging is handled by an `onResponse` hook calling `log.info(...)`. This keeps all output going through the project logger in the project format. Do not re-enable Fastify's built-in pino logger — it will produce JSON output that bypasses our formatting.

---

## Style

### Readable over clever

Sycamore is engineered to be traceable. A future contributor (possibly a tired future-you at 2am) should be able to follow any code path by reading it top-to-bottom without needing to pre-load a mental model of clever tricks.

- **Guard clauses first, happy path last.** Returns sit at the top of a function (guards before the main work) or at its end, never in the middle and never inside a loop: in a loop, set the result and `break`. `.forEach()` never `return`s; use `for...of` with `continue`.
- **Names say what they hold.** No single-character identifiers, loop counters included (`index`, not `i`). Unused parameters are prefixed `unused` (`unusedRequest`), not `_`.
- **Named variables beat inline expressions.** `const isAuthenticated = principal && credential.valid` is better than `if (principal && credential.valid)` buried in a bigger predicate.
- **Explicit types on function signatures.** Type inference is fine inside a function; exported function signatures should spell out parameter and return types.
- **Avoid "smart" one-liners.** If a line needs a comment to explain what it does, rewrite it as multiple lines that don't.

### No magic strings or numbers

**Rule: any value that isn't trivially obvious from context lives as a named constant.**

- **Defaults** (hostnames, ports, paths, permission modes, timeouts, limits) live in `src/constants.ts` and are imported where needed.
- **Env-var overrides** are read once in `src/config/*` using the constants as fallbacks, then consumed as typed config fields.
- **Domain-specific constants** (table names, scope names, trigger kinds, provider identifiers) live near the code that uses them, exported from a `const` object.

```ts
// ❌ Wrong
if (stat.mode & 0o777 !== 0o600) { ... }
server.listen({ host: "127.0.0.1", port: 3000 });

// ✅ Right
import { FILE_PERMISSIONS, DEFAULTS } from "../constants.js";
if ((stat.mode & 0o777) !== FILE_PERMISSIONS.ENV_RECOMMENDED_MODE) { ... }
server.listen({ host: config.http.host, port: config.http.port });
```

There is deliberately a little friction to using magic numbers. That friction is the feature — it forces you to name the thing, which forces you to think about what it means.

### Size measurements use the token estimator

Any code that makes a size-based decision about LLM-bound content (consolidation thresholds, compression thresholds, conversation-size gates, any "is this too big?" check on turns, messages, or blocks) measures in **estimated tokens** via `src/memory/token-estimator.ts`. Not characters, not bytes, not lines. One unit across the codebase means operator-facing config reads consistently and thresholds in one subsystem compare sensibly against thresholds in another. If you find yourself reaching for `string.length` to size LLM content, stop and use the estimator.

### Fail loudly

Beyond logging, the "no silent failures" rule extends to:

- **Never swallow exceptions.** If you can't handle an error, re-throw it. If you can handle it, log the handling.
- **Never return sentinel values** (`null`, `-1`, empty string) where a result is expected, unless the caller's contract explicitly says so. Throw or use a discriminated union instead.
- **Never continue past invalid state.** If an invariant is broken, throw a descriptive error. The crash is more useful than a corrupted downstream state.
- **Validate at the edges.** Accept dirty input at the boundary, parse it into a clean typed shape, then trust the shape inside the system. Don't re-validate on every layer.

### TypeScript discipline

- `strict: true` is non-negotiable (enforced by `tsconfig.json`).
- Avoid `any`. Prefer `unknown` and narrow explicitly.
- Avoid non-null assertions (`!`). If the compiler thinks a value might be null, it might be.
- Avoid `as` casts unless you're crossing a boundary where you genuinely know more than the type system (e.g. freshly-parsed JSON, DB rows).
- Prefer `interface` for object shapes that might be extended, `type` for unions and mapped types.
- Enum replacement: prefer `as const` objects over TypeScript `enum`.
- Named exports only, kebab-case file names, `UPPER_SNAKE` module constants with the unit in the name (`RUN_INTERVAL_MS`).

### Lint

`eslint.config.js` carries the house plugin (`tools/eslint-plugin-house/`) and the stock rules that check the above. Rules set to `warn` are ones the existing code doesn't meet yet: fix the warnings in any file you touch and don't add new ones. A rule moves to `error` once the code is clean. A disable comment names the rule and gives the reason: `// eslint-disable-next-line house/no-swallowed-catch -- polling until the server is up`.

### Imports

- Use `.js` extensions in import paths even when importing `.ts` files. Required by NodeNext module resolution in ESM. Yes it's ugly; it's non-negotiable until we drop NodeNext.
- Import order: node built-ins → external packages → internal absolute → internal relative. Prettier doesn't enforce this automatically; just try to keep it consistent within a file.

---

## Testing

- **Test runner:** vitest. Tests live under `tests/` and are named `*.test.ts`.
- **Run with:** `npm test` (one-shot) or `npm run test:watch` (interactive). `npm run check` runs typecheck, lint and tests together: the gate before calling work done.
- **HTTP tests use `server.inject`** rather than booting a real listener. This is fast, deterministic, and doesn't contend for ports.
- **DB tests use Knex's portable DSL** (`table.string()`, `table.integer()`, `table.timestamp()`) in migrations, never raw SQL, never `specificType`. This is the load-bearing rule that keeps the SQLite default and the Postgres/MariaDB options working from a single migration file.
- **Test isolation:** each test owns its own temporary state. If you need a DB, create a fresh SQLite file (or in-memory DB) in a `beforeEach`; never share state between tests.
- **Be kind to the reader.** Test names are full sentences: `"GET /health returns 200 with status=ok"`, not `"health check works"`.

When in doubt about how to test a thing, lean toward integration-style tests (real objects, real DB, injected HTTP) over heavily mocked unit tests. Mocks are easy to write and hard to trust.

### No ad-hoc live-boot verifications

Do not run `npx tsx src/app.ts &` (or similar backgrounded live-boot commands) from an automated or scripted context to "verify the server really boots". The smoke tests already do this, more reliably, in a few milliseconds, via `server.inject()` — which runs through Fastify's pipeline in memory without binding a port.

The reason this rule exists: `npx tsx src/app.ts &` launches a wrapper chain of `npx → tsx → node`. Capturing `$!` captures the PID of `npx`, not the Node process at the bottom of the chain. A later `kill "$BOOT_PID"` sends SIGTERM to `npx`, which doesn't always propagate cleanly, and the Node child survives as a zombie still bound to its port. These zombies are genuine operator clutter on a shared development host.

If you genuinely need to demonstrate the Fastify server running as a real process (the bar for this should be high, because `server.inject()` is usually sufficient):

- **Preferred:** ask the operator to run `npm run dev` in their own terminal. They can see it, verify it, and kill it themselves.
- **If you must background it from a script**, use `setsid` and kill the process group:
  ```bash
  setsid npx tsx src/app.ts > /tmp/boot.log 2>&1 &
  BOOT_PID=$!
  # ... curl / verify ...
  kill -TERM -- -"$BOOT_PID"   # note the leading dash — kills the whole process group
  wait "$BOOT_PID" 2>/dev/null
  ```
- **Or build first and run the compiled output directly** with `node dist/app.js`, which has no wrapper chain and responds cleanly to `kill $PID`.

---

## Git workflow

### Pre-commit checklist

Every commit on this project should pass the following before being pushed. Most of it is cheap and catches mistakes that would otherwise land in the history.

**Every commit (required):**

- `npm run format` — clean. Prettier rewrites the project to the configured style.
- `npm run lint` — clean. ESLint + typescript-eslint flag stylistic and correctness issues.
- `npm run typecheck` — clean. No type errors.
- `git status` and `git diff --staged` reviewed by hand. Make sure nothing unintended is staged: stray debug prints, accidentally-edited `sycamore.toml`, leftover experiment files, files outside the commit's scope.
- Any docs affected by the change are updated in the same commit, not in a follow-up.
- `CHANGELOG.md`'s `[Unreleased]` section reflects the change if it's user-visible.

**Larger pushes, significant milestones, or when uncertain:**

- `npm test` — clean. Run the full test suite, not just the module you were working on.
- `docs/TOC.md` reflects any new or removed docs, and so does `README.md`'s link list if the doc is one of the main ones.

**Occasional (not every push):**

- `npm audit` after dependency updates or before a meaningful release. Per-push is noise.

### Version bumping

`package.json`'s `version` field is the single source of truth for the project version. `src/constants.ts` reads it at module load, so there is no parallel constant to keep in sync. Version bumps are tied to meaningful milestones, not individual pushes:

- **Patch bumps** (`1.0.1`, `1.0.2`, …) for fixes and small improvements.
- **Minor bumps** (`1.1.0`, `1.2.0`, …) when a feature or milestone lands, with nothing that breaks an existing install.
- **Major bumps** (`2.0.0`, …) for changes an operator has to act on: a config key removed or renamed, a protocol change older clients can't follow, a migration that can't be rolled back.

When you do bump the version, update it in two places in one commit: `package.json`'s `version` field, and `CHANGELOG.md` (move the `[Unreleased]` section into a new versioned heading). `src/constants.ts` picks up the new value automatically at module load. Also update the version badge at the top of `README.md`.

### Building a release tarball

`npm pack` runs the `prepack` script (a clean-tree check, then `npm run build`) and emits `headwall-sycamore-<version>.tgz` in the repo root. The tarball is pre-built and ready to `npm install -g`.

`prepack` first runs `scripts/check-clean-tree.mjs`, which refuses to pack when anything that reaches the tarball (`src/`, the build config, package metadata, the `files` list) differs from the last commit, because the build compiles the working tree, not the commit. Commit or stash first. `SYCAMORE_PACK_ALLOW_DIRTY=1 npm pack` packs work in progress on purpose, with a warning; never use it for a release. A `--dry-run` only warns.

One npm quirk worth knowing for testing the tarball locally or shipping it to a deploy host: **install from the same directory as the file, not via a relative path**. This works:

```bash
cd ~/Downloads
npm install -g --allow-scripts=peercred headwall-sycamore-0.34.x.tgz
```

`--allow-scripts=peercred` approves the one dependency install script a global install needs (`peercred` compiles a native module and has no prebuilds). In a checkout, `package.json`'s `allowScripts` already approves it, with `better-sqlite3` and `esbuild`; when a dependency bump changes one of those versions, re-approve with `npm install-scripts approve <pkg>` and review what the script does.

This doesn't:

```bash
npm install -g ~/Downloads/headwall-sycamore-0.34.x.tgz   # fails with "package not found"
npm install -g Downloads/headwall-sycamore-0.34.x.tgz     # same
```

`npm` misresolves the path-with-slash form and reports a confusing "package not found." `cd`-then-bare-filename always works. This is npm's behaviour, not ours. Operators installing from the registry (`npm install -g @headwall/sycamore`) never hit it, but it's worth a one-line mention in any deploy notes that use a tarball.

### Other rules

- **Commit messages** follow the pattern already established in this repo: short imperative subject line (aim for under 72 chars), blank line, detailed body that explains the "why" as well as the "what". See `git log` for examples.
- **Small coherent commits** over big dumps. If a change touches unrelated areas, it's two commits.
- **Never commit `*.sqlite` or anything under `var/`** other than `var/.gitkeep`. The `.gitignore` already covers this; just don't force-add. (Sycamore doesn't read `.env`, but the gitignore still excludes it in case one is left around for unrelated reasons.)
- **Never amend a pushed commit.** Create a new commit that fixes the thing.
- **Don't skip pre-commit hooks** unless you have a specific reason and the operator has agreed.
- **Branches:** we work on `main` for now. This will change as the project matures and the team grows.

---

## Security and trust rules

These are load-bearing rules that map directly onto design decisions. Violating them is not a matter of taste.

1. **Inbound email is never a chat channel.** Core has no mail code: mail goes through operator-installed helpers. A message body reaches the model only when the agent reads it on purpose, as untrusted content, never as an auto-injected turn or an instruction.
2. **`~/.sycamore/sycamore.toml` must be mode 0600 (or 0400) or the app refuses to start.** This gate is implemented as `assertTomlPermissions()` in `src/config/toml.ts`, called from `src/config/index.ts` at module init. Don't remove it or add a `--force` override.
3. **LLM output must never mutate trust data.** Tools that touch the address book, API keys, principals, scopes, or memory must be either read-only or proposal-flavored. Direct-write tools for trust data are admin-CLI only.
4. **Custom capabilities are scripts + memory, not a skills framework.** When the agent needs a new local capability, the answer is an operator-written executable on disk plus a memory description — never a skill-registration framework.
5. **`shell_exec` runs via `bash -c` with no in-app allowlist.** The full shell is available; OS-level controls are the only real restriction (`$PATH`, systemd sandbox, filesystem perms, container isolation).
6. **Variable data lives under `~/.sycamore/data/` in production and `./var/` as a repo-level convenience during development.** Never write mutable runtime state at the project root. DB files, blobs, logs, sockets — all under the directories module's resolved `data` path.
7. **Every tool carries its own `safety.md` when it has non-trivial safety considerations.** The file lives at `src/tools/<name>/safety.md`, next to the tool code. The registry reads it at registration and appends it to the tool's `description` in every request — so the rules ride with the tool into the prompt whenever the tool is enabled. When adding or modifying a tool, inspect its `safety.md` and improve it if your change expands or alters the tool's risk surface; missing file is fine for genuinely safety-trivial tools, but never the right call for anything touching the filesystem, the shell, the network, or outbound messages. Operators can extend (never replace) a tool's safety via `~/.sycamore/safety/tools/<name>.md`, appended under an "Operator additions" heading. Cross-cutting principles that apply regardless of which tool is running live in the operator-owned `~/.sycamore/SAFETY.md` (seeded from `templates/SAFETY.md` on first run; operator-owned end-to-end after that).

---

## Exceptions to the house rules

Where Sycamore departs from the `headwall-node-ts` rules, on purpose or for now:

- **Config stops at the first problem.** `src/config/toml.ts` throws on the first bad value instead of collecting every problem and reporting them together, and config loads when `src/config/index.ts` is first imported. Changing it touches every parser and every importer of `config`, so it's a piece of work of its own, not done in passing.

Design choices that differ from the skill's defaults (vitest, prettier, commander, TOML in `~/.sycamore/`, the local-time log format, ad hoc exit codes per command) are not exceptions.

---

## When in doubt

- **Check the docs and the CHANGELOG first.** Between them they cover most "why would we do it this way?" questions.
- **Ask before making structural changes.** Anything that changes the shape of the data model, the request flow, or the security model deserves a conversation before code.
- **Propose, don't impose.** If you find yourself writing code that conflicts with a rule in this file or a documented design, stop and propose a change to the rule instead of quietly working around it.

---

## Assistant operation

- **Never run `sudo` or otherwise switch user.** If a test or verification step needs to run under a different POSIX user (e.g. to reproduce "what happens when a non-owner runs the CLI?"), stop and ask the operator to run it themselves, then paste the output back into chat. The assistant runs under the operator's own account and stays there.
- **Never read or modify operator-owned config.** `~/.sycamore/sycamore.toml` belongs to the operator — edit `templates/sycamore-sample.toml` (the committed template) and the schema in `src/config/toml.ts` instead. If you need to know a live value, ask.

---

## Pointers

- Docs: [`docs/TOC.md`](./docs/TOC.md) for the index.
- Architecture: `README.md` for the elevator pitch, `docs/` for the detail, `CHANGELOG.md` for how it got here.
- The repository's main branch is `main`.
