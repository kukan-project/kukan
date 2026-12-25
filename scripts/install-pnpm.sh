#!/bin/sh
# Installs the pnpm that package.json's `packageManager` names, checked against
# the sha512 recorded there — what `corepack prepare` did, without corepack,
# which Node 25 and later no longer ship. Used by the Dockerfile and the CDK
# Pipelines synth step; run from the repository root (or wherever package.json
# is), as a user who can write to the prefix.
#
# Usage: sh scripts/install-pnpm.sh [prefix]   (default /usr/local)
set -eu

prefix=${1:-/usr/local}
spec=$(node -p "require('./package.json').packageManager")
version=${spec#pnpm@}
version=${version%%+*}
hash=${spec##*+sha512.}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# node rather than curl or wget, and sha512sum: it is the one tool every place
# this runs is sure to have (the Alpine image has no curl, older macOS no
# sha512sum). Nothing is written unless the hash matches.
node -e '
  const [url, hash, out] = process.argv.slice(1)
  fetch(url).then(async (res) => {
    if (!res.ok) throw new Error(`${url}: ${res.status}`)
    const body = Buffer.from(await res.arrayBuffer())
    const actual = require("node:crypto").createHash("sha512").update(body).digest("hex")
    if (actual !== hash) throw new Error(`${url}: sha512 is ${actual}, not ${hash}`)
    require("node:fs").writeFileSync(out, body)
  })
' "https://registry.npmjs.org/pnpm/-/pnpm-$version.tgz" "$hash" "$tmp/pnpm.tgz"

mkdir -p "$prefix/lib/pnpm" "$prefix/bin"
tar -xzf "$tmp/pnpm.tgz" -C "$prefix/lib/pnpm" --strip-components=1
ln -sf ../lib/pnpm/bin/pnpm.cjs "$prefix/bin/pnpm"
"$prefix/bin/pnpm" --version
