#!/bin/bash
#
# Get a fresh machine ready to run Sycamore.
#
#   scripts/bootstrap.sh            check, then offer to install what's missing
#   scripts/bootstrap.sh --check    check only; change nothing
#   scripts/bootstrap.sh --yes      install without asking
#
# What it looks at:
#
#   - Podman and its rootless helpers (apt systems only for installing;
#     elsewhere it says what to install). This is all the Podman route
#     (contrib/podman/sycamore-podman) needs: Node and Go run inside
#     containers.
#   - Your account's subordinate uid/gid ranges, which rootless Podman needs.
#   - Whether `podman info` works as you.
#   - Node, for a bare-metal install or working on Sycamore itself. Never
#     installed from here: it suggests nvm or NodeSource instead.
#
# The one step that needs root is the apt install, which runs through sudo
# and shows the command first.

set -euo pipefail

readonly MIN_PODMAN_VERSION="4.4.0"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly REPO_ROOT
# Rootless Podman on Debian and Ubuntu: the user-namespace tools, the
# rootless network stack, and a user D-Bus session for systemd cgroups.
readonly APT_PACKAGES=(podman uidmap passt dbus-user-session git)

is_check_only=false
is_assume_yes=false
problem_count=0

say() {
  echo "$*"
}

ok() {
  echo "  ✓ $*"
}

warn() {
  echo "  ! $*"
}

problem() {
  echo "  ✗ $*"
  problem_count=$((problem_count + 1))
}

usage() {
  sed -n '3,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

# True when the first version is at least the second.
is_version_at_least() {
  local actual="$1"
  local wanted="$2"
  [[ "$(printf '%s\n%s\n' "${wanted}" "${actual}" | sort -V | head -n 1)" == "${wanted}" ]]
}

confirm() {
  local question="$1"
  if [[ "${is_assume_yes}" == true ]]; then
    return 0
  fi
  if [[ ! -t 0 ]]; then
    say "  (not a terminal, so not asking: run again with --yes to go ahead)"
    return 1
  fi
  local answer
  read -r -p "${question} [y/N] " answer
  [[ "${answer}" =~ ^[Yy]$ ]]
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) is_check_only=true ;;
    --yes | -y) is_assume_yes=true ;;
    --help | -h)
      usage
      exit 0
      ;;
    *)
      echo "bootstrap: unknown option: $1 (try --help)" >&2
      exit 2
      ;;
  esac
  shift
done

if [[ "$(id -u)" -eq 0 ]]; then
  echo "bootstrap: run this as the account that will run the agents, not as root." >&2
  echo "           It uses sudo for the one step that needs it." >&2
  exit 2
fi

# ── Packages ───────────────────────────────────────────────────────────
say "Packages"
has_apt=false
command -v apt-get >/dev/null && command -v dpkg-query >/dev/null && has_apt=true

if [[ "${has_apt}" == true ]]; then
  missing_packages=()
  for package in "${APT_PACKAGES[@]}"; do
    if dpkg-query -W -f='${Status}' "${package}" 2>/dev/null | grep -q "install ok installed"; then
      ok "${package}"
    else
      warn "${package} isn't installed"
      missing_packages+=("${package}")
    fi
  done

  if [[ ${#missing_packages[@]} -gt 0 ]]; then
    install_command=(sudo apt-get install -y "${missing_packages[@]}")
    if [[ "${is_check_only}" == true ]]; then
      problem "missing packages; install with: ${install_command[*]}"
    else
      say ""
      say "  This will run:"
      say "    sudo apt-get update"
      say "    ${install_command[*]}"
      if confirm "  Go ahead?"; then
        sudo apt-get update
        "${install_command[@]}"
        ok "installed ${missing_packages[*]}"
      else
        problem "missing packages; install with: ${install_command[*]}"
      fi
    fi
  fi
else
  warn "no apt here, so not installing anything"
  for tool in podman git newuidmap; do
    if command -v "${tool}" >/dev/null; then
      ok "${tool}"
    else
      problem "${tool} not found: install Podman (with its rootless helpers) and git from your distribution"
    fi
  done
fi

# ── Podman ─────────────────────────────────────────────────────────────
say ""
say "Podman"
if command -v podman >/dev/null; then
  podman_version="$(podman version --format '{{.Client.Version}}' 2>/dev/null || true)"
  if [[ -z "${podman_version}" ]]; then
    problem "podman is installed but didn't report a version"
  elif is_version_at_least "${podman_version}" "${MIN_PODMAN_VERSION}"; then
    ok "podman ${podman_version}"
  else
    problem "podman ${podman_version} is older than ${MIN_PODMAN_VERSION} (Debian bookworm ships 4.3; use trixie or Ubuntu 24.04 or newer)"
  fi
else
  problem "podman isn't installed"
fi

login="$(id -un)"
for id_file in /etc/subuid /etc/subgid; do
  if grep -q "^${login}:" "${id_file}" 2>/dev/null; then
    ok "${id_file} has a range for ${login}"
  else
    problem "${id_file} has no range for ${login}; add one with:
      sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 ${login}
    then run: podman system migrate"
  fi
done

if command -v podman >/dev/null; then
  if podman info >/dev/null 2>&1; then
    is_rootless="$(podman info --format '{{.Host.Security.Rootless}}' 2>/dev/null || true)"
    cgroup_version="$(podman info --format '{{.Host.CgroupsVersion}}' 2>/dev/null || true)"
    ok "podman info works (rootless: ${is_rootless:-unknown}, cgroups: ${cgroup_version:-unknown})"
    if [[ "${cgroup_version}" != "v2" ]]; then
      warn "the agents' containers run systemd, which wants cgroups v2"
    fi
  else
    problem "podman info fails as ${login}; run it to see why"
  fi
fi

# ── Node (bare metal and development only) ─────────────────────────────
say ""
say "Node (only for a bare-metal install or working on Sycamore; the Podman route doesn't need it)"
min_node_version="$(sed -n 's/.*"node": *">=\([0-9.]*\)".*/\1/p' "${REPO_ROOT}/package.json")"
if command -v node >/dev/null; then
  node_version="$(node --version | sed 's/^v//')"
  node_path="$(command -v node)"
  if is_version_at_least "${node_version}" "${min_node_version}"; then
    ok "node ${node_version} (${node_path})"
  else
    warn "node ${node_version} (${node_path}) is older than Sycamore's minimum, ${min_node_version}"
    is_node_usable=false
  fi
else
  warn "node isn't installed"
  is_node_usable=false
fi

if [[ "${is_node_usable:-true}" == false ]]; then
  say "    If you need it, either:"
  say "      - nvm (per user, no root): https://github.com/nvm-sh/nvm"
  say "          nvm install ${min_node_version%%.*} && nvm alias default ${min_node_version%%.*}"
  say "      - NodeSource (system-wide apt repo): https://github.com/nodesource/distributions"
fi

# ── Summary ────────────────────────────────────────────────────────────
say ""
if [[ "${problem_count}" -gt 0 ]]; then
  say "${problem_count} thing(s) to sort out before running Sycamore in Podman (see ✗ above)."
  exit 1
fi
say "Ready for Podman. Next:"
say "  contrib/podman/sycamore-podman build"
say "  contrib/podman/sycamore-podman create"
