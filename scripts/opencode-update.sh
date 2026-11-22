#!/usr/bin/env bash
#
# Install an OpenCode release for every agent on this host.
#
# Usage:
#   scripts/opencode-update.sh            # the latest release
#   scripts/opencode-update.sh 1.19.5     # a particular version
#
# Each version gets its own folder, and /usr/local/bin/opencode is a symlink
# to the one in use:
#
#   /usr/local/lib/opencode/<version>/opencode
#   /usr/local/bin/opencode -> /usr/local/lib/opencode/<version>/opencode
#
# Rolling back is one command:
#
#   sudo ln -sfn /usr/local/lib/opencode/<version>/opencode /usr/local/bin/opencode
#
# Swapping the link doesn't disturb a running `coding` helper job: its sandbox
# keeps the binary it started with. Old versions stay until you delete them
# (about 200 MB each).
#
# The release comes from OpenCode's official installer, run into a throwaway
# home so it touches nothing of yours. Run this as a user who can sudo; only
# the final install and link need root.

set -euo pipefail

readonly INSTALL_ROOT="/usr/local/lib/opencode"
readonly LINK_PATH="/usr/local/bin/opencode"
readonly INSTALLER_URL="https://opencode.ai/install"
readonly LATEST_URL="https://registry.npmjs.org/opencode-ai/latest"
readonly VERSION_PATTERN='^[0-9]+\.[0-9]+\.[0-9]+$'

TARGET_VERSION="${1:-}"
if [[ -z "${TARGET_VERSION}" ]]; then
  TARGET_VERSION="$(curl -fsSL "${LATEST_URL}" | python3 -c 'import json, sys; print(json.load(sys.stdin)["version"])')"
fi
if [[ ! "${TARGET_VERSION}" =~ ${VERSION_PATTERN} ]]; then
  echo "That doesn't look like a version: ${TARGET_VERSION}" >&2
  exit 1
fi

CURRENT_VERSION="$("${LINK_PATH}" --version 2>/dev/null || echo none)"
if [[ "${CURRENT_VERSION}" == "${TARGET_VERSION}" ]]; then
  echo "Already on ${TARGET_VERSION}"
  exit 0
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "${WORK_DIR}"' EXIT

# Run the official installer into the throwaway home. The PATH leaves out
# /usr/local/bin: the installer exits early, downloading nothing, when the
# opencode it finds on PATH already reports the requested version.
curl -fsSL "${INSTALLER_URL}" -o "${WORK_DIR}/install.sh"
if ! HOME="${WORK_DIR}" PATH="/usr/bin:/bin" \
  bash "${WORK_DIR}/install.sh" --version "${TARGET_VERSION}" --no-modify-path \
  > "${WORK_DIR}/install.log" 2>&1; then
  echo "The OpenCode installer failed:" >&2
  cat "${WORK_DIR}/install.log" >&2
  exit 1
fi

NEW_BINARY="${WORK_DIR}/.opencode/bin/opencode"
if [[ ! -x "${NEW_BINARY}" ]]; then
  echo "The installer finished but left no binary at ${NEW_BINARY}:" >&2
  cat "${WORK_DIR}/install.log" >&2
  exit 1
fi
REPORTED_VERSION="$(HOME="${WORK_DIR}" "${NEW_BINARY}" --version)"
if [[ "${REPORTED_VERSION}" != "${TARGET_VERSION}" ]]; then
  echo "The download says it's ${REPORTED_VERSION}, not ${TARGET_VERSION}; stopping" >&2
  exit 1
fi

sudo install -d -m 755 "${INSTALL_ROOT}/${TARGET_VERSION}"
sudo install -m 755 "${NEW_BINARY}" "${INSTALL_ROOT}/${TARGET_VERSION}/opencode"
# Swap the link in one step: make the new link alongside, then rename it over
# the old one (or over the plain file an earlier install left).
sudo ln -sfn "${INSTALL_ROOT}/${TARGET_VERSION}/opencode" "${LINK_PATH}.new"
sudo mv -Tf "${LINK_PATH}.new" "${LINK_PATH}"

echo "opencode ${CURRENT_VERSION} -> ${TARGET_VERSION}"
# The folder names are versions checked against VERSION_PATTERN, so ls is safe here.
# shellcheck disable=SC2012
echo "Installed versions: $(ls -1v "${INSTALL_ROOT}" | tr '\n' ' ')"
echo "Roll back with: sudo ln -sfn ${INSTALL_ROOT}/<version>/opencode ${LINK_PATH}"
echo "Run one small coding job before trusting the new version with real work."
