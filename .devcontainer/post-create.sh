#!/bin/sh
# Run once, when the dev container is created (docs/dev-container.md)
set -eu

sh scripts/install-pnpm.sh "$(npm prefix -g)"
# Replaces a node_modules installed on the host instead of stopping to ask
pnpm install --frozen-lockfile --config.confirmModulesPurge=false

# The review by another model (docs/development-flow.md). Not pinned: the CLI
# has to be recent for the current models. Without a sign-in it goes unused.
npm install -g @openai/codex || echo 'Codex CLI was not installed; the review falls back to Fable' >&2
