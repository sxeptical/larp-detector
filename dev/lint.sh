#!/bin/sh
# Lints the Firefox build with Mozilla's addons-linter (via web-ext): the same
# checks addons.mozilla.org runs on upload. The Firefox build, not the repo, is
# linted because dev/package.sh adapts the manifest for Firefox.
set -e
cd "$(dirname "$0")/.."
sh dev/package.sh >/dev/null
VERSION=$(node -p "require('./manifest.json').version")
DIR=$(mktemp -d)
trap 'rm -rf "$DIR"' EXIT
unzip -q "dist/larp-detector-$VERSION-firefox.zip" -d "$DIR"
npx --yes web-ext@10 lint --source-dir "$DIR"
