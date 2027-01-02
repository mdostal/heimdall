#!/usr/bin/env bash
# Install a prebuilt release; no compiler or Git checkout is needed.
set -euo pipefail

PACKAGE_NAME="pantheon-heimdall"
# Override only to test a locally staged release before owner-approved publication.
INSTALL_SOURCE="${HEIMDALL_INSTALL_SOURCE:-https://github.com/mdostal/heimdall/releases/latest/download/pantheon-heimdall.tgz}"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=13

err() {
  echo "error: $*" >&2
}

if ! command -v npm >/dev/null 2>&1; then
  err "npm was not found on PATH."
  err "Install Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 (which bundles npm) and re-run this script."
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  err "node was not found on PATH."
  err "Install Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 and re-run this script."
  exit 1
fi

node_version="$(node --version)"
node_version="${node_version#v}"
node_major="${node_version%%.*}"
node_rest="${node_version#*.}"
node_minor="${node_rest%%.*}"

if [ "$node_major" -lt "$MIN_NODE_MAJOR" ] || { [ "$node_major" -eq "$MIN_NODE_MAJOR" ] && [ "$node_minor" -lt "$MIN_NODE_MINOR" ]; }; then
  err "Heimdall requires Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0, but found ${node_version}."
  err "Upgrade Node.js and re-run this script."
  exit 1
fi

echo "Installing ${PACKAGE_NAME} globally (from ${INSTALL_SOURCE})..."
if ! npm install -g "${INSTALL_SOURCE}"; then
  err "npm install -g ${INSTALL_SOURCE} failed."
  err "If this is a permissions error, see: https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally"
  exit 1
fi

if ! command -v heimdall >/dev/null 2>&1; then
  err "Installed ${PACKAGE_NAME}, but the 'heimdall' command was not found on PATH."
  err "Check that npm's global bin directory is on your PATH (npm config get prefix)."
  exit 1
fi

heimdall --help
echo "Heimdall is installed. Start with 'heimdall serve'; optionally run 'heimdall agent init'."
