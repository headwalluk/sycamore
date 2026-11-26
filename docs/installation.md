# Installing Sycamore

This guide takes you from a freshly-installed Linux box to a running Sycamore agent that you can chat with. It assumes you have a Raspberry Pi (or any Linux machine), an operator account with `sudo`, and a few minutes for setup.

> None of these instructions are dangerous to follow on a fresh machine, but read each block before pasting.

## What you're building

Sycamore is one process that runs as a long-lived service, owned by **one dedicated POSIX user** (let's call them `coop`). That user is the agent. Its `~/.sycamore/` is the agent's identity, its `~/Projects/` is the agent's workspace, and the OS is the security boundary. You'll chat with it from your **operator account** (`pfaulkner`, say) over a Unix socket at `/var/sycamore/coop.sock`.

This split (agent user vs. operator user) is the load-bearing design choice. The agent has its own home directory, its own filesystem permissions, its own systemd-user service. You stay in your own account.

There's no network port to secure. Chat, the CLI and the scheduler all go through the socket and the database, and the HTTP listener is off unless you turn it on with `[http] enabled = true`.

## System requirements

- **Linux**, with systemd as PID 1. Raspberry Pi OS (64-bit), Debian, Ubuntu, Fedora, Arch all work.
- **Node.js 24.21 or newer** (the current LTS line). `node --version` to check.
- **A C toolchain.** Sycamore depends on `peercred`, which identifies who is connecting to the chat socket and compiles a small native module on install.
  - Debian / Ubuntu / Pi OS: `sudo apt install build-essential python3`
  - Fedora: `sudo dnf groupinstall "Development Tools"`
  - Arch: `sudo pacman -S base-devel`
- **An operator account with `sudo`** for the one-time setup steps below. Your normal login.

If you don't already have Node 24, the easiest install is via NodeSource:

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node --version  # should print v24.21 or later
```

(That's the Debian-flavoured route. For other distros, see [nodejs.org](https://nodejs.org/) or use [fnm](https://github.com/Schniz/fnm) for per-user Node management.)

## Step 1: Create the agent's POSIX user

Pick a short, memorable name that fits the agent's purpose. The example here uses `coop`; substitute whatever you like, and use it consistently for the rest of the guide.

```bash
sudo useradd -m -s /bin/bash coop
sudo passwd coop  # set a password if you want to log in directly; otherwise skip
```

The agent user needs a real home directory (`/home/coop`) and a usable shell. They do **not** need `sudo`, do not need to be in any admin groups, and should not have a public-facing password if you can avoid it. You'll switch to this account from your operator account using `sudo -iu coop`.

## Step 2: Set up the chat socket directory

Sycamore exposes its chat interface as a Unix socket at `/var/sycamore/coop.sock`. To let your operator account connect to that socket without giving you full access to the agent's home directory, the socket directory uses a dedicated `sycamore` POSIX group with a setgid bit.

This is the **only** part of the install that needs root, and it runs once per host:

```bash
# Run from your operator account (with sudo). NOT from the agent account.
AGENT_USER=coop                       # the agent's POSIX user (from step 1)
OPERATOR_USER="$(whoami)"             # you

sudo groupadd -f sycamore
sudo mkdir -p /var/sycamore
sudo chown root:sycamore /var/sycamore
sudo chmod 3775 /var/sycamore         # 3775 = sticky + setgid, group-writable
sudo usermod -aG sycamore "${AGENT_USER}"
sudo usermod -aG sycamore "${OPERATOR_USER}"
```

> **Important:** both the agent user and the operator user must **log out and back in** before the new group membership takes effect. If you're on SSH, that means disconnecting and reconnecting. If you skip this, `sycamore init` and the daemon both refuse to start with an error about `/var/sycamore`.
>
> If a fresh login still doesn't pick up the group (`id` doesn't list `sycamore`), **reboot**. A surviving tmux server, an SSH control connection or a lingering systemd user manager can keep the old session alive.

Why the sticky bit: every agent on the host can write to `/var/sycamore`, so without it any agent (or anything it runs) could delete another agent's socket and bind its own in its place. With it, only a socket's owner can remove it. The daemon refuses to start if the bit is missing.

Why a dedicated group rather than `adm`: `adm` on Debian-flavoured systems means "log reader" and grants `/var/log/*` access as a side effect. Sycamore's group is dedicated and has no other purpose, which keeps the access surface narrow.

## Step 3: Install Sycamore (as the agent user)

Switch to the agent account:

```bash
sudo -iu coop
```

You should now see a prompt like `coop@hostname:~$`. Everything from here through step 9 runs as `coop`.

Point npm's global prefix at the agent's own `~/.local/`, so global installs land in its home directory rather than in the system-wide location:

```bash
npm config set prefix "$HOME/.local"
npm config get prefix       # should print /home/coop/.local
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
```

This writes to `coop`'s own `~/.npmrc` and leaves the host's npm alone. Skip it and `npm install -g` fails with `EACCES` on a NodeSource install, because the default prefix there is `/usr`, which the agent can't write to (and shouldn't).

Install the package globally:

```bash
npm install -g --allow-scripts=peercred @headwall/sycamore
```

`--allow-scripts=peercred` lets npm build `peercred`, the small native module that tells the daemon who is connecting to the chat socket. It has no prebuilt binaries, so it compiles on install (hence the C toolchain above). Newer npm versions only run a dependency's install script when you approve it: without the flag npm 11 warns and still builds it, and a later npm may skip it, leaving a daemon that can't identify anyone on the socket. Approve exactly this one package; don't turn install scripts on wholesale.

> **Installing from a tarball:** to install a release tarball (or one you built with `npm pack`) instead of the registry package, `cd` into the directory containing the `.tgz` first, then invoke `npm install` with the bare filename:
>
> ```bash
> cd ~/Downloads
> npm install -g --allow-scripts=peercred headwall-sycamore-<version>.tgz
> ```
>
> Don't pass a relative path like `npm install -g Downloads/headwall-sycamore-<version>.tgz`. npm misresolves it and the install fails with a confusing "package not found" error. The bare-filename + same-directory form is the working shape, and it gives the same result as a registry install.

Verify the install:

```bash
sycamore --version          # prints the version
which sycamore-daemon       # ~/.local/bin/sycamore-daemon
```

If `sycamore` isn't found, check that `npm config get prefix` prints `~/.local` and that `~/.local/bin` is on your `$PATH` (see the prefix step above).

## Step 4: First-run setup

Run the init command. It's safe to repeat: it only writes files that are missing and never overwrites one you've edited.

```bash
sycamore init
```

This does the following:

1. Refuses early if the system isn't ready (no systemd, Node older than 22, `/var/sycamore/` missing or not writable, agent user not in the `sycamore` group, an existing `~/.sycamore/` that isn't yours or isn't mode `0700`, …). The error message tells you exactly what's wrong.
2. Creates `~/.sycamore/` at mode `0700` (owner-only).
3. Drops template files into place: `SOUL.md` (the agent's identity), `SAFETY.md` (operator-owned safety rules), `sycamore.toml` (the operator-facing config, mode `0600`), the memory directory structure with a starter `core.md`, and an avatar image. It also creates the runtime directories under `~/.sycamore/`, so the CLI works before the daemon has ever started.
4. Drops the systemd user units into `~/.config/systemd/user/`: `sycamore.service` (the daemon), plus two timer pairs. One pair, `sycamore-dream.service` and `sycamore-dream.timer`, runs nightly memory consolidation. The other, `sycamore-housekeeping.service` and `sycamore-housekeeping.timer`, tidies memory and bios (see Step 11). Init installs the units but doesn't enable them. It writes them for the install it's running from: `ExecStart` points at the `sycamore` commands it found, and the units' `PATH` includes `~/.local/bin` and the directory of the `node` it ran under. So helpers run through `shell_exec` can find anything you install with `npm install -g`, and an nvm install works too. Re-running init never overwrites an installed unit. If one differs from what init would write, init says so, and `sycamore init --rewrite-units` replaces it, keeping the old file beside it. Put your own changes in a drop-in (`systemctl --user edit sycamore`) rather than the unit itself, and a rewrite leaves them alone.
5. Prints a "Next steps" block with the manual bits init can't do for you.

You'll see the next-steps block at the end. The rest of this guide walks through those steps.

## Step 5: Add a provider API key

Sycamore needs at least one LLM provider. The quickest way is `provider set-key`, which reads the key from stdin so it never lands in your shell history:

```bash
cat | sycamore provider set-key anthropic
# paste the key, press Enter, then Ctrl-D
```

The command won't read a key typed straight at it, so pipe it in (as above) or pass `--from-file <path>`. Use `openrouter` instead of `anthropic` for an OpenRouter key, and add `--replace` to change a key that's already set. To do it by hand instead, open the TOML in your editor:

```bash
${EDITOR:-nano} ~/.sycamore/sycamore.toml
```

Find the `[providers.anthropic]` or `[providers.openrouter]` section, uncomment it, and paste your API key. For example:

```toml
[providers.anthropic]
api_key = "sk-ant-api-..."
```

Save and close. The TOML file is checked at mode `0600`, so Sycamore will refuse to start if it's group- or world-readable. `init` sets this for you on first creation; if you ever copy the file across a machine and the permissions get loosened, `chmod 0600 ~/.sycamore/sycamore.toml` fixes it.

See [`configuration-reference.md`](./configuration-reference.md) for everything else you can put in `sycamore.toml`.

## Step 6: Initialise the database

```bash
sycamore db migrate
```

This creates the agent's SQLite database under `~/.sycamore/data/sycamore.sqlite` and applies all migrations. Idempotent.

## Step 7: Create your operator principal and contact

The agent needs to know who **you** are. This is two pieces:

1. A **principal**: the trust identity. The thing that authorises you to chat.
2. A **contact**: the address-book entry that pairs your principal to identifiers (your POSIX login, your email address).

Creating the principal makes both. A `user` principal gets its own contact, already linked, plus a placeholder bio file:

```bash
# 1. Create the principal (and its contact). Note the slug it prints.
sycamore principal create --name "Your Name"
# → Principal created.
#   ID                 <uuid>
#   Kind               user
#   Name               Your Name
#   Self-contact ID    <uuid>
#   Self-contact slug  <slug>
#   Bio file           /home/coop/.sycamore/address-book/<slug>.md

# 2. Add your POSIX login to that contact as a gateway-allowed identifier.
sycamore contact add-id <slug> --kind posix_login --value $YOUR_OPERATOR_USER --primary --gateway
```

(Substitute `<slug>` and `$YOUR_OPERATOR_USER` for the slug printed by step 1 and your operator account name.)

When you connect to the agent from your operator account (with the TUI, or through sycamore-web), the daemon checks the connecting peer's POSIX login (via `SO_PEERCRED`) against the address book. The `posix_login` identifier with `--gateway` is what tells the daemon "this account is allowed to chat as this principal."

## Step 8: Give the inner monologue a program

While it's idle, the agent jots notes to itself, and a monologue program reads them back so it can think them over. The monologue is on by default, but it does nothing until a program reads the notes, and `sycamore doctor` warns until one exists. `sycamore init` printed the command, with the right path for your install. It looks like this:

```bash
sycamore program create --name reflections --daydream \
  --conversation-mode monologue \
  --prompt-file ~/.local/lib/node_modules/@headwall/sycamore/templates/daydreams/daydream-reflect.md
```

`--daydream` runs it on the daydream schedule, when the agent is idle. See [`programs/monologue.md`](./programs/monologue.md) for what the monologue does and how to change the prompt.

## Step 9: Start the daemon

```bash
systemctl --user enable --now sycamore
```

This starts the daemon now AND enables it to start automatically on boot. Verify:

```bash
systemctl --user status sycamore
```

You should see `active (running)`. The daemon will be listening on `/var/sycamore/coop.sock`.

> **Reboot survival:** systemd-user services are stopped when the user logs out unless **linger** is enabled. From your operator account (one-time, sudo):
>
> ```bash
> exit                                  # back to operator account
> sudo loginctl enable-linger coop
> ```
>
> Without this, the agent stops running the moment you disconnect.

## Step 10: Try chatting

From your **operator account** (not the agent account), connect with the Go TUI ([`sycamore-client`](https://github.com/headwalluk/sycamore-client)), pointing it at the agent's socket, `/var/sycamore/coop.sock`. Or add the agent to sycamore-web.

You should see the agent's welcome. Type a message and the agent replies after a moment.

If you get `EACCES` or "permission denied," you forgot to log out and back in after step 2. Disconnect from SSH and reconnect, then try again.

## Step 11: Turn on memory upkeep

Do this on day one. Without it, memory grows and is never tidied.

Sycamore's "dream" cycle compresses short-term memory into long-term once a day. You can run it on demand (`sycamore memory dream`), or have systemd run it for you:

```bash
# Back to the agent account
sudo -iu coop
systemctl --user enable --now sycamore-dream.timer
```

The timer fires at 03:00 local time daily (with up to five minutes of random jitter). You can verify with `systemctl --user list-timers sycamore-dream.timer`.

A companion **housekeeping** timer tidies memory and bios over time (deduplicating and de-rotting long-lived files, decanting old daily notes into topic files, pruning old records). It's off in the shipped config, and the default target list is only `bios`. That isn't enough on its own: the dream files new core facts under `## Unfiled` in `core.md`, and only the `core` target sorts them, so without it that section grows for ever. Every target has its own gates (a bio needs three dream-update sections before it's touched, for example), so it's safe to switch them on from the start. In `sycamore.toml`:

```toml
[housekeeping]
enabled = true
model = "chat"   # a Sonnet-class alias; the core tidy is poor on a fast model
targets = ["bios", "core", "long_term", "conversations", "programs", "shell_output", "captures"]
```

`sycamore housekeeping --dry-run` previews what would run without calling a model or writing anything. Then enable the timer, which runs at 03:30, just after the dream:

```bash
systemctl --user enable --now sycamore-housekeeping.timer
```

The housekeeping run can also take a nightly backup first: add `"backup"` to `targets` and set `[backup] dir`. See [`backup.md`](./backup.md).

See [`housekeeping.md`](./housekeeping.md) for what the dream and housekeeping passes actually do.

## Where things live

After install:

| Path                                            | What it is                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------- |
| `/var/sycamore/coop.sock`                       | Chat socket, operator → agent over Unix domain socket                         |
| `~/.local/bin/sycamore`                         | The CLI entry point (also: `sycamore-daemon` as the long-running entry)       |
| `~/.local/lib/node_modules/@headwall/sycamore/` | The installed package (templates, compiled JS, systemd units)                 |
| `~/.sycamore/sycamore.toml`                     | The operator-facing config, the file you edit                                 |
| `~/.sycamore/SOUL.md`                           | The agent's identity prompt, injected on every request                        |
| `~/.sycamore/SAFETY.md`                         | Operator-owned safety rules, also injected on every request                   |
| `~/.sycamore/memory/`                           | Long-term and short-term memory files (markdown)                              |
| `~/.sycamore/address-book/`                     | Per-contact bio markdown files                                                |
| `~/.sycamore/data/sycamore.sqlite`              | Conversations, turns, principals, contacts, programs, triggers                |
| `~/.config/systemd/user/sycamore.service`       | The systemd unit (customise with a drop-in: `systemctl --user edit sycamore`) |
| `~/helpers/`                                    | Operator-written executables the agent can invoke via `shell_exec`            |

## Next reads

- [`configuration-reference.md`](./configuration-reference.md): every section of `sycamore.toml`, plus the operator-curated files (`SOUL.md`, `SAFETY.md`, address-book bios).
- [`housekeeping.md`](./housekeeping.md): how the agent tidies memory and bios over time.
- [`memory.md`](./memory.md): the memory model, the dream, and how consolidation works.
- [`programs/overview.md`](./programs/overview.md): scheduled and long-running work.
- [`cli.md`](./cli.md): every `sycamore` command.
- [`backup.md`](./backup.md): backing the node up.
- [`components.md`](./components.md): installing shared helpers from the hub.
- [`mcp.md`](./mcp.md): connecting the agent to remote MCP tool servers.

## Troubleshooting

**`sycamore: command not found`.** `~/.local/bin` isn't on your `$PATH`. See step 3.

**`sycamore init` says "this Linux host does not appear to use systemd as PID 1".** Sycamore's v1.0 deployment story assumes systemd. Other init systems (OpenRC, runit) are out of scope for now.

**`sycamore init` or the daemon refuses with a `/var/sycamore/` error.** You skipped the log-out-and-back-in step after `usermod -aG sycamore`. Disconnect from SSH and reconnect. If `id` still doesn't list `sycamore` after a fresh login, reboot.

**Connecting to the socket says EACCES.** Your operator account isn't in the `sycamore` group. Re-run the `usermod -aG sycamore <operator>` step from step 2, then log out and back in.

**`Connection rejected: no address book entry with posix_login …`.** The socket accepted you but the address book doesn't know your login. Re-check step 7: the identifier must be `--kind posix_login`, its value must be your operator login (not the agent's), and it needs `--gateway`.

**`FATAL: … sycamore.toml has unsafe file permissions`.** Run `chmod 0600 ~/.sycamore/sycamore.toml`. The TOML contains your provider API key; loose perms would expose it.

**`Alias validation failed`** in the journal, or **`Provider "…" is not configured`.** No API key for the provider the model aliases use, so the daemon won't start. See step 5.

**The agent is running but not responding to chat.** Check `journalctl --user -u sycamore -f` for errors. Most often: an invalid API key.
