---
title: The memory model
summary: How Sycamore remembers. The five markdown memory tiers (SOUL, SAFETY, core, long-term, short-term), which are global vs per-contact, long-term memory as a catalog (an index, pinned topics, catalog_read), how a conversation flows into short-term and then long-term memory, the token-management mechanisms (consolidation, the nightly dream, per-turn compression), change events that correct memory something made untrue, how to hand-edit the memory files safely and undo via the vault, and how to troubleshoot when memory misbehaves.
updated: 2026-11-26
---

# The memory model

Sycamore keeps its memory as **plain markdown files on disk**. No vector store, no embedding index. A memory strategy reads those files and builds them into every request. This doc covers the tiers, how a conversation turns into durable memory, how to edit the files by hand, and how to troubleshoot.

Sycamore supports multiple memory management strategies. This doc describes the shipped one, `standard-2026-04`, which is the only one today.

---

## 1. The model at a glance

Five tiers are read from disk and injected into the request, in this order:

| Tier           | On disk                                           | Scope                        |
| -------------- | ------------------------------------------------- | ---------------------------- |
| **SOUL**       | `~/.sycamore/SOUL.md`                             | **Global**, one file         |
| **SAFETY**     | `~/.sycamore/SAFETY.md`                           | **Global**, one file         |
| **core**       | `~/.sycamore/memory/core.md`                      | **Global**, one file         |
| **long-term**  | `~/.sycamore/memory/long-term/*.md` (a catalog)   | **Global**, the whole folder |
| **short-term** | `~/.sycamore/memory/short-term/<contact_id>/*.md` | **Per-contact**              |
| (monologue)    | `~/.sycamore/memory/short-term/self/*.md`         | **The inner monologue only** |

Paths resolve from `[directories]`; these are the defaults. Injected alongside these, but not as "tiers", are the current contact's **bio**, a one-line **roster** of every contact, and the [context-TOC](./configuration-reference.md#context-toc-blocks) blocks.

**The distinction that matters is global vs per-contact:**

- **SOUL, SAFETY, core, and long-term are global.** The same files are read for _every_ conversation, whatever the contact or surface (the chat socket, a program run, an event). So a durable fact promoted into `core.md` or a `long-term` topic file is visible in **every** chat.
- **Short-term is per-contact**, bucketed by `short-term/<contact_id>/`. It holds the recent, not-yet-promoted conversation summaries for _that_ contact. A conversation with no contact, such as an ordinary program run, falls back to a shared top-level pool. The agent's [inner monologue](./programs/monologue.md) has its own bucket, `short-term/self/`, which no chat reads; its thoughts reach chats only through the dream.

So the answer to "how is memory shared across chats?" is this. The recent raw detail is contact-scoped, in short-term. Anything durable becomes global once the nightly dream promotes it into core and long-term.

### Long-term memory is a catalog

Long-term memory is too big to send in full with every request, so it isn't. Each request gets:

- **an index**: one line per topic file, with its title, a one-line summary and its size;
- **pinned topics** in full, up to a token budget (`[memory.long_term].pin_budget_tokens`, 16k by default);
- **the last few days of daily notes** in full (`recent_dailies_days`, 3 by default);
- older daily notes that haven't been filed into topics yet, listed in the index by date and the topics they cover.

The agent opens anything else with the **`catalog_read`** tool, which is always available, read-only, and can only reach the memory folder. Every read is counted, so you can see which memories are actually used: `sycamore catalog stats memory`. Pin a topic that's needed in nearly every conversation with `sycamore catalog pin memory <topic>`. Only you can pin; the agent can't change its own memory.

**Moving an existing node onto the catalog** (upgrading to 0.52.0 or later), as the agent's own user:

1. `sycamore database migrate`, before starting the new version. It adds the table read counts are kept in. Production never migrates by itself, and warns at startup if you've missed it.
2. `sycamore catalog reindex memory` writes a one-line summary for each existing topic, one small model call each. Topics without a summary are listed by title alone, which is much harder for the agent to choose from.
3. If daily notes have piled up, file them into topics with `sycamore housekeeping --target long_term --force`, a batch per run. Each daily costs a few model calls, so run a large backlog where you can watch it, then add `long_term` to `[housekeeping].targets` to keep up nightly.
4. After a week or two of normal use, `sycamore catalog stats memory` shows which topics the agent opens most. Pin the ones it needs in nearly every conversation.

### The flow, in three hops

```
conversation turns ──(consolidation)──▶ short-term/<contact>/  ──(nightly dream)──▶ long-term/ + core.md + bios
```

1. Completed turns accumulate in the conversation.
2. When the conversation grows past a threshold, **consolidation** summarises its oldest turns into a short-term file (per-contact) and drops them from the live history.
3. Overnight, the **dream** reads short-term across contacts, promotes durable facts into a dated daily file in `long-term`, `core.md`, and contact bios, then clears the short-term it consumed. Later, housekeeping **decants** each daily into the topic files.

The three verbs in that pipeline are distinct mechanisms. The next section separates them, because they're easy to conflate.

---

## 2. How memory forms and moves

Three separate token-management mechanisms run at different times. Keep them straight.

### Consolidation: conversation → short-term

Runs **after each turn**, and is purely **token-triggered**. If the conversation's estimated size exceeds a threshold, the oldest turns are LLM-summarised into a new `short-term/<contact_id>/<timestamp>.md` file and removed from the live history. A per-conversation watermark tracks how far it's consolidated. It summarises down to about 40% of the threshold and always keeps the last few turns raw. `/new` drains everything remaining in the conversation being left into short-term, in the background, and closing a conversation does the same. The nightly dream also folds any open chat conversation (socket, not programs or events) idle for an hour or more (up to 20 a night, newest first), so a thread nobody returns to still reaches memory.

The threshold is **per-conversation**. If `[memory.consolidation].threshold_pct` is set and the model's context window is known, it's that percentage of the window. Otherwise it's the absolute `threshold_tokens` (default **8000**). Set `threshold_pct` when you route aliases at small-context local models. An absolute 8000-token threshold is wrong for an 8k-window model.

_Config `[memory.consolidation]`: `threshold_tokens`, `threshold_pct`, `model_alias` (`fast`), `target_pct` (40), `min_keep_turns` (8). See [configuration-reference](./configuration-reference.md#memory--housekeeping)._

### Per-turn compression: shrink big fields, keep the turn

Also runs **after each turn**, just before the consolidation check, and it is **not** consolidation. It walks prior turns and compresses individual **oversized fields** (a huge `tool_result`, a long assistant reply) into shadow summaries. The turns stay in history, just smaller. The **N most-recent turns are exempt** (a "hot buffer", default **3**), so recent detail stays available for follow-ups.

This is why a single giant tool output can still bite. While it's in the hot buffer it isn't compressed, so a large `shell_exec` dump in a recent turn sits raw until it ages out. That's exactly what [bounded `shell_exec` output](./configuration-reference.md#toolsshell_exec) prevents at the source.

_Config `[memory.compression]`: only `enabled`, `model_alias`, `hot_buffer_size`. The per-field size thresholds are built-in, not TOML knobs._

### The nightly dream: short-term → long-term + core + bios

A once-a-day pass (the `sycamore-dream.timer` systemd unit, ~03:00, **opt-in**). It first closes the [inner monologue](./programs/monologue.md), finalising it into `short-term/self/`, and folds open chat conversations that have been idle for an hour or more (up to 20, newest first; the rest wait for the next night). Then it reads all short-term files in one LLM call and promotes what's durable: a new `long-term/<timestamp>-dream.md` file, new facts under `## Unfiled` in `core.md`, and dated sections appended to contact bios, then refreshes any contact headlines those bios have made stale. It then **deletes the short-term files it consumed**, but only if it actually wrote something durable, so nothing is lost on a failed run. A bio update for someone without a bio file (or whose name matches more than one contact) can't be filed, so it goes in that night's long-term file under `## Bio updates not filed`, with the reason, rather than being lost. Nothing moves it into a bio later, so if the person matters, create their contact and copy the lines across. If the dream can't record its change events, it stops before writing anything and keeps short-term. A reply cut off at its output limit writes nothing and keeps short-term for the next dream; consolidation likewise leaves its watermark where it was when its summary is cut off. A lockfile (`~/.sycamore/data/dream.lock`) stops two dreams overlapping. Housekeeping and backups take the same lock.

The dream uses the consolidation model, `[memory.consolidation].model_alias`. Run it by hand any time with `sycamore memory dream`.

**Turn on housekeeping when you turn on the dream.** Nothing sorts the `## Unfiled` section except housekeeping's `core` target, so without it that section grows every night. See [Enabling housekeeping](./housekeeping.md#enabling-housekeeping-and-the-nightly-timer).

> The dream is **append-only**. Over weeks that accretes duplicates and stale facts. Tidying that up is a separate, slower pass: **[housekeeping](./housekeeping.md)**. Dream writes. Housekeeping reconciles.

### Change events: forgetting what stopped being true

Housekeeping settles two versions of the same fact, keeping the newer. It can't see that one change makes other, differently worded facts untrue. When WhatsApp was removed, the dream recorded "WhatsApp was removed", but core memory went on describing the `whatsapp_send` tool, because nothing connected the two.

So the dream also lists **change events**: things that used to be true and have stopped. A tool removed, a device retired, something replaced or moved. Each one has a date and a few search terms, and is stored in the database (`sycamore memory changes` lists them). Plans don't count until they happen, and new facts on their own aren't changes.

At the end of the same dream, a **change sweep** fixes the memory each event made stale:

1. It searches `core.md`, every file in `long-term/` and every bio for the event's terms. That's a plain text search, so the model only sees the files that mention the change.
2. For each file, the model returns a short list of line edits: replace this line, or delete it. Sycamore checks the list and applies it, so a line the model doesn't name doesn't change. A part that's no longer true is trimmed; a line whose history still matters becomes past tense ("used to …, until 2026-10-11"); usage notes for something that's gone are deleted. Headings can be renamed but never deleted, and lines dated as a record of the past are left alone.
3. Every file it changes is snapshotted to the vault first.

`SOUL.md` and `SAFETY.md` are yours, so the sweep never edits them. If one mentions a change, the log says so and `sycamore memory changes` lists it as needing you.

The way to tell an agent something has ended is to say so in a conversation. The dream picks it up that night. For an agent with older memory that predates change events, `sycamore memory changes scan ~/.sycamore/memory/long-term/*-dream.md` looks for changes in the recent dailies, and `sycamore memory changes apply --dry-run` shows what the sweep would do before `apply` does it.

---

## 3. Editing the memory files by hand

All the memory tiers are plain markdown you can open and edit: `SOUL.md`, `SAFETY.md`, `core.md`, the `long-term/` and `short-term/` files, and the address-book bios. Hand-editing is supported, but know what else writes them.

**What you can edit freely:**

- **`SOUL.md`** (the agent's identity) and **`SAFETY.md`** (cross-cutting safety rules) are **operator-owned**. No first-party process ever rewrites them. Edit them directly. They're yours.

**What to edit carefully, because Sycamore also writes them:**

- **`core.md`** and **`long-term/`**: the **dream appends** to these nightly, and (if enabled) the **housekeeping** passes **rewrite them in place** (filing core's `## Unfiled` facts and keeping core to its budget, decanting dailies into topic files). A hand edit survives an append, but can be reconciled away by a housekeeping rewrite. To keep a core section exactly where it is, mark its heading `<!-- keep -->`; see [housekeeping.md](./housekeeping.md#core-keeping-coremd-to-a-budget-core).
- **Topic files** start with a few lines of frontmatter: `title`, `summary` (the line shown in the index), `updated`, and `pinned` if you've pinned it. Housekeeping rewrites the title and summary when it merges new notes in, and always keeps your `pinned`. Refresh every summary with `sycamore catalog reindex memory --refresh`.
- **Bios** (`address-book/*.md`): the same. The dream appends, bio-housekeeping rewrites.
- **`short-term/`**: don't hand-edit expecting persistence. The dream **deletes** these once it consumes them.

**The undo net is the vault.** Before the dream or any **housekeeping** pass overwrites one of these files, it takes a **vault** snapshot, so a bad run is one command to roll back:

```bash
sycamore vault list    memory/core.md            # versions, newest first
sycamore vault diff    memory/core.md            # what changed vs the latest version
sycamore vault restore memory/core.md <when>     # roll back (itself reversible)
```

The vault versions markdown under `~/.sycamore/` (memory, bios, `SOUL.md`, `SAFETY.md`) and refuses the database, secrets, and TOML. The dream snapshots `core.md` and each bio before it appends, and stamps every snapshot from one run with the same time, so undoing a bad dream means restoring each file it touched to that version. Its long-term notes go in a new file each night, so to undo those, delete the file. A restore puts back the whole file, so anything written to it since (a housekeeping tidy, say) goes too. See [housekeeping.md](./housekeeping.md#the-vault-per-file-version-history).

**Practical caveat:** the dream and housekeeping read a file, work on it, then write it back. An edit you save in between is lost. Edit outside their window (03:00 to 03:30 by default, plus however long they run), or check `systemctl --user list-timers` first. All first-party writes are atomic, so a concurrent reader never sees a half-written file.

---

## 4. Troubleshooting

The tools are `sycamore memory dream`, `sycamore housekeeping`, `sycamore catalog …` and `sycamore vault …` (see [cli.md](./cli.md)). `sycamore catalog list memory` shows every topic with its size and summary. For everything else, inspect the files directly (`ls -la ~/.sycamore/memory/short-term/*/`, `du -sh ~/.sycamore/memory/*`), and bios with `sycamore contact show <slug>`.

**Memory isn't updating.** The dream promotes short-term into long-term and core, so if those look stale the dream probably didn't run. Check the timer with `systemctl --user list-timers sycamore-dream.timer`. It's opt-in, so it may simply be disabled. Then check the lock: the dream never clears a stale `~/.sycamore/data/dream.lock` itself, so a leftover one blocks every dream. The lockfile records the PID that took it (`cat` it to see), so check that process is gone and no dream, housekeeping run or backup is running, then `rm` it. Housekeeping and backups do clear an old lock themselves, but only once the process that took it has exited. Force a run with `sycamore memory dream`. The output reports what it updated, or "Another dream is in progress" if the lock is held.

**A conversation overflows the context window.** Consolidation shrinks a growing conversation, but a burst can outrun it. The usual cause is a large tool output landing raw in a recent turn, exempt from compression by the hot buffer. This is what caused a context overflow on a production agent in July 2026. Three mitigations: bounded `shell_exec` output (on by default) caps the biggest offender. Lower `[memory.consolidation].threshold_pct` if you route a small-context model. And `/new` starts a fresh conversation immediately. Grep the logs for `consolidation triggered`, `turn compressed`, and `prompt is too long`.

**Facts are stale or duplicated.** Bios grow repeated `## Dream updates` sections, `## Unfiled` in `core.md` keeps growing, and `long-term/` accumulates a file per night. That's the append-only dream doing its job. **[housekeeping](./housekeeping.md)** is the fix: the `bios`, `core`, and `long_term` targets file, de-duplicate and de-rot (vault-backed). Only `bios` is on by default, so add the others to `[housekeeping].targets`.

**The agent still believes something that has ended.** Check `sycamore memory changes`. If the change isn't listed, the dream never heard about it: tell the agent in a conversation, or run `sycamore memory changes scan` over the daily that mentions it. If it's `pending` with a reason, the sweep will retry it on the next dream (three attempts). If it's `skipped`, its search terms matched too many files to trust. An event that was applied but missed a line is easiest fixed by hand; the vault keeps every version the sweep wrote.

**The agent doesn't seem to know something it used to.** Long-term memory is looked up, not preloaded, so check the topic is in the index with a useful summary (`sycamore catalog list memory`), and whether the agent opened it (`sycamore catalog stats memory`). A topic with no summary, or a vague one, is easy to miss: run `sycamore catalog reindex memory`. If it's needed in nearly every conversation, pin it.

**A memory file is getting huge.** Size is controlled by the long-term decant (which files old dailies into topic files, and splits a topic that grows past `topic_max_tokens`) and the core and bio housekeeping tidies, **not** by a hard size cap. Some `max_size_kb` / `max_age_hours` keys appear in the config schema but are **not currently enforced**, so don't rely on them. If a file is unwieldy, run the relevant `sycamore housekeeping` target, or hand-edit and let the vault back you up.

---

## See also

- **[housekeeping.md](./housekeeping.md)**: the tidy passes that reconcile what the dream writes, and the vault in full.
- **[configuration-reference.md](./configuration-reference.md#memory--housekeeping)**: every `[memory.*]`, `[vault]`, and `[housekeeping]` knob.
- **[cli.md](./cli.md)**: the `sycamore memory dream`, `housekeeping`, and `vault` command reference.
