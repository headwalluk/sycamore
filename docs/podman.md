---
title: Running Sycamore in Podman
summary: How to run Sycamore agents in rootless Podman, one agent per container, with `contrib/podman/sycamore-podman`. Covers what you need, building an image from a git ref, creating an agent (the questions it asks, what it sets up, connecting sycamore-tui over SSH), day-to-day commands, upgrading to a new image, backups and restores, removing an agent, how the container is put together (fixed uids, volumes, SSH host keys, the restricted key, the Quadlet unit), running several agents, and troubleshooting.
updated: 2026-11-17
---

# Running Sycamore in Podman

[installation.md](./installation.md) sets up an agent on a Linux machine by hand. This page does the same thing inside a rootless Podman container, with one script doing the work. Each container is a normal single-agent install: one agent user, one daemon, one chat socket. You chat with it from your own machine with `sycamore-tui`, over SSH into the container.

Why bother? The container gives each agent its own filesystem, its own users and its own installed version of Sycamore. Upgrading is "build a new image, move the agent onto it", and going back is the same command with the old image. The agent's data lives on volumes that outlast any container.

## What you need

- **Linux** with systemd, on amd64 or arm64. A Raspberry Pi works.
- **Podman 4.4 or newer**, set up for rootless use (your account needs a range in `/etc/subuid` and `/etc/subgid`, which most distributions add for new users). Check with `podman info`.
- **git and bash.** You don't need Node on the host: Sycamore is built inside the image.
- **About 2 GB of disk** for the images, plus whatever your agents keep.
- **An Anthropic API key.** An OpenRouter key is optional.
- **An SSH key pair.** The script uses `~/.ssh/id_ed25519.pub` if you have one.

`scripts/bootstrap.sh` checks the software on a fresh machine (Podman and its version, git, `uidmap`, subuid/subgid ranges, `podman info`, cgroups v2; not disk space, the SSH key, the architecture or systemd) and, on Debian or Ubuntu, offers to install what's missing (Podman, its rootless helpers and git, through `sudo apt-get`). `--check` only reports. It also says whether Node is there and new enough, which only matters for a bare-metal install or working on Sycamore.

## Quick start

1. Clone the repo:

   ```bash
   git clone https://github.com/headwalluk/sycamore.git ~/src/sycamore
   cd ~/src/sycamore
   ```

2. Build an image. This takes a few minutes on a laptop and ten or so on a Pi:

   ```bash
   contrib/podman/sycamore-podman build
   ```

3. Create an agent. It asks for a name, your API keys, your SSH key, your name and an SSH port, then sets everything up:

   ```bash
   contrib/podman/sycamore-podman create
   ```

4. Chat:

   ```bash
   sycamore-tui --instance <name>
   ```

## Building an image

```bash
contrib/podman/sycamore-podman build [<git ref>]
```

The ref defaults to `HEAD`. The script exports that commit into a clean directory and builds from there, so a given ref always gives the same image and uncommitted changes never sneak in. (It warns you if you have some.) The image is tagged twice:

- `localhost/sycamore:<version>-<commit>`, for example `1.0.0-c9785bd`. This tag never moves. Agents run from it.
- `localhost/sycamore:<version>`, which the next build of the same version takes over.

The image is the official Node image (Debian trixie, Node at an exact version), with Sycamore installed system-wide into `/usr/local`, systemd, sshd, and the tools helpers commonly use: git, curl, jq, python3, rsync and sqlite3. It holds nothing about any agent: no users, no config, no keys.

## Creating an agent

```bash
contrib/podman/sycamore-podman create
```

It asks:

| Question            | Default                      | Notes                                                                                             |
| ------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------- |
| Agent name          | none                         | Lowercase letters, digits and hyphens. It becomes a login name, the hostname and the socket name. |
| Anthropic API key   | none                         | Not shown as you type. The built-in model aliases use Anthropic.                                  |
| OpenRouter API key  | skip                         | Optional.                                                                                         |
| Your SSH public key | `~/.ssh/id_ed25519.pub`      | The key you'll connect with.                                                                      |
| Your name           | from your account            | How the agent knows you.                                                                          |
| SSH port            | the first free one from 2222 | On `127.0.0.1` only.                                                                              |

Then it:

1. Writes the agent's setup into `~/.config/sycamore-podman/<name>/` and a Quadlet unit into `~/.config/containers/systemd/sycamore-<name>.container`.
2. Starts the container (`systemctl --user start sycamore-<name>`) and waits for systemd inside it.
3. Runs the agent's setup as the agent's user: `sycamore init`, your keys through `sycamore provider set-key` (sent on stdin, so they never appear in a command line), the agent's name in `SOUL.md`, `[chat] operators` set to your login, housekeeping switched on with the targets [installation.md](./installation.md) recommends for day one plus `backup`, `sycamore db migrate`, your principal and contact with your login attached, the `reflections` program for the inner monologue, then the daemon and both memory timers.
4. Waits for the chat socket.
5. Adds the container's SSH host key to `~/.ssh/known_hosts`, read straight from the container.
6. Builds `sycamore-tui` in a throwaway Go container and installs it in `~/.local/bin/`, unless it's already there.
7. Adds an `[instance.<name>]` to `~/.config/sycamore-client/config.toml`.

For a script, every answer has an option, and `--yes` stops it asking: `--name`, `--anthropic-key-file`, `--openrouter-key-file`, `--ssh-key`, `--person-name`, `--port`, plus `--image`, `--person-login`, `--memory` (default `2g`), `--no-tui`, `--rebuild-tui`, `--bin-dir`, `--known-hosts`, `--client-config`, and `--client-repo` / `--client-ref` for building the TUI from another repository or ref. The name must start with a letter and be at most 31 characters. Without `--ssh-key` the script tries `id_ed25519`, then `id_ecdsa`, then `id_rsa`. Key files are read once and never copied.

The agent starts with the stock `SOUL.md` apart from its name. Fill in who it works with and what it's for the same way as on any other install: edit the file (`sycamore-podman shell <name>`, then `nano ~/.sycamore/SOUL.md`), or tell the agent and let it propose the change.

## Day to day

| Command                                       | What it does                                                 |
| --------------------------------------------- | ------------------------------------------------------------ |
| `sycamore-podman list`                        | Your agents, whether each is running, and its image.         |
| `sycamore-podman status <name>`               | The container, the image version, the daemon and the timers. |
| `sycamore-podman logs <name> [-f]`            | The daemon's log. `-f` follows it.                           |
| `sycamore-podman doctor <name>`               | Runs `sycamore doctor` inside. Run it after every upgrade.   |
| `sycamore-podman shell <name>`                | A shell as the agent's user, for the `sycamore` CLI.         |
| `sycamore-podman start\|stop\|restart <name>` | The container's systemd service.                             |

Each agent is an ordinary `systemctl --user` service on your machine, `sycamore-<name>.service`, so `systemctl --user status` and `journalctl --user -u` work too. For agents to start at boot without you logging in, enable linger once: `loginctl enable-linger $USER`. `create` reminds you if it's off.

## Upgrading

Build an image from the new version, then move the agent onto it:

```bash
git pull
contrib/podman/sycamore-podman build
contrib/podman/sycamore-podman upgrade <name> localhost/sycamore:<version>-<commit>
contrib/podman/sycamore-podman doctor <name>
```

`upgrade` changes the image in the Quadlet unit and restarts the service, which replaces the container. The volumes stay, so the agent keeps its memory, database, config and SSH host key. On boot, the new container recreates the users and refreshes the agent's systemd units for the new image (`sycamore init --rewrite-units`). It prints the command to go back to the old image if you need to.

Read the CHANGELOG's upgrade notes first, as you would on any install. Steps it asks for (a new setting, say) still apply: do them in `sycamore-podman shell <name>`.

## Backups

```bash
contrib/podman/sycamore-podman backup <name> [<directory>]
contrib/podman/sycamore-podman restore <name> <home.tar> <ssh.tar>
```

`backup` stops the agent, exports its two volumes to tar files, and starts it again. It stops the agent because a copy of a SQLite database taken while it's being written can be broken. The tar files hold the agent's API keys and memory, so they're private from the moment they're created (mode 0600). Keep them somewhere private. Both exports go to a hidden staging directory first, and the two files only appear once both have been written and checked, so a failed backup leaves nothing behind. Either way, an agent that was running is started again.

`restore` checks that both files are readable archives before it stops anything. It then saves a copy of the agent's current volumes under `~/.local/state/sycamore-podman/<name>/pre-restore-<time>/` and replaces both volumes with the files you give it. If an import fails, it puts the saved data back and starts the agent, so a bad restore doesn't leave the agent with nothing. The saved copy holds API keys and memory as well: delete it once you're happy with the restore.

For backups without stopping the agent, Sycamore's own backup (`[backup]` in `sycamore.toml`, see [backup.md](./backup.md)) works inside the container as anywhere else.

## Removing an agent

```bash
contrib/podman/sycamore-podman remove <name>                # keeps the data
contrib/podman/sycamore-podman remove <name> --delete-data  # deletes it
```

Without `--delete-data`, the volumes and the setup directory stay, so you can back them up first. Run the command again with `--delete-data` to delete them. Neither touches your client config or `known_hosts`.

## How the container is put together

This is the detail behind the commands, for when something needs looking into.

**systemd runs the container.** systemd is PID 1, so Sycamore runs exactly as it does on a bare-metal host: the daemon is a `systemctl --user` service of the agent's user, with linger, and the dream and housekeeping timers run on schedule.

**Users are recreated on every boot, with fixed uids.** Users live in `/etc/passwd`, which is lost each time the container is replaced. A boot-time service (`sycamore-container-setup`) recreates them from `~/.config/sycamore-podman/<name>/setup/`, which is mounted read-only at `/etc/sycamore-podman`. The agent is always uid 2000 and you are always uid 3000, so files on the volumes keep their owners. Both are in the `sycamore` group.

**You connect as yourself, inside the container.** Sycamore identifies whoever is on the chat socket by their uid (`SO_PEERCRED`). So you get your own user in the container, and `sycamore-tui` logs in as you over SSH and forwards the socket. Your key is restricted to that forwarding:

```text
restrict,port-forwarding,permitlisten="127.0.0.1:1",command="/bin/false" ssh-ed25519 AAAA…
```

That's the same line used for bare-metal agents. It gives no shell. The key option `port-forwarding` would also allow TCP forwarding, so the container's sshd turns that off (`AllowTcpForwarding no`) and allows only local socket forwarding (`AllowStreamLocalForwarding local`). Only the people in the setup directory may log in, keys only.

On a bare-metal agent host, the same key line needs the same two settings in that host's sshd config, in a `Match User` block for the people who chat with the agent, or a chat key can also open TCP connections from the host.

**Two volumes per agent:**

| Volume                 | Mounted at           | Holds                                                         |
| ---------------------- | -------------------- | ------------------------------------------------------------- |
| `sycamore-<name>-home` | `/home/<name>`       | Everything the agent owns: config, memory, database, helpers. |
| `sycamore-<name>-ssh`  | `/etc/ssh/host-keys` | The container's SSH host key.                                 |

The host key has its own volume so it survives upgrades. If it were made fresh for each container, `ssh` would warn about a changed host key after every upgrade. (The image deliberately has none: one baked in would be shared by every agent.)

**SSH is on loopback.** The container's port 22 is published on `127.0.0.1:<port>` only. To reach an agent from another machine, use an SSH `ProxyJump` through the host in `~/.ssh/config`, and point the client's `host` at that alias.

**The memory cap needs the memory cgroup.** `create` caps each container's memory (`--memory 2g` by default) when the kernel gives rootless containers the memory controller. When it doesn't, it says so and leaves the cap out.

## Several agents on one machine

Create each one with its own name. `create` picks the next free SSH port. Agents don't share anything: each container has its own filesystem, users and `/var/sycamore`.

Keep `[http]` off (it's off by default). It would only matter if you put agents in a shared Podman pod, where they share `127.0.0.1`: two agents would both want port 3000, and each could reach the other's API. The same goes for anything else that listens on loopback, such as a helper's browser.

## Troubleshooting

**`create` says "no memory cap".** The kernel has the memory cgroup off. Raspberry Pi OS does this by default (`cgroup_disable=memory` in `/proc/cmdline`). To turn it on, add `cgroup_enable=memory` to the end of the line in `/boot/firmware/cmdline.txt` and reboot. The agent runs fine without a cap.

**The service fails to start.** Look at `systemctl --user status sycamore-<name>` and `journalctl --user -u sycamore-<name>`. To see Podman's own error, run the `ExecStart` line from the status output by hand.

**Agent setup failed.** `create` stops and prints the error. Look around with `sycamore-podman shell <name>`, then start again with `sycamore-podman remove <name> --delete-data` and `create`.

**`sycamore-tui` says the host key doesn't match.** Your `known_hosts` has an old key for that port, usually from an agent you removed. `ssh-keygen -R "[127.0.0.1]:<port>"` clears it. `create` does this itself when it adds a new agent's key.

**The TUI connects but is refused.** The agent didn't recognise you. Check that your login is attached to your contact: `sycamore-podman shell <name>`, then `sycamore contact list` and `sycamore contact show <slug>`. `sycamore-tui --probe` shows where the connection fails.

## Wrap-up

The design keeps Sycamore unchanged inside the container: the same `init`, the same CLI, the same systemd units and the same peer-credential identity as a bare-metal install. The container adds an install you can replace, volumes that carry the agent across versions, and one script that does the setup an operator would otherwise type.
