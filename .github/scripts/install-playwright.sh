#!/bin/sh
# Installs a Playwright browser and the system packages it needs, with
# retries. Run it from the folder whose node_modules has Playwright.
#
# Usage: install-playwright.sh <browser>
#
# The packages come first, on their own and as root. With
# `playwright install --with-deps`, Playwright starts apt-get through sudo,
# and a `timeout` that isn't root can't stop it: apt-get lives on, keeps the
# dpkg lock, and every retry fails on that lock. Here timeout is root too, so
# apt-get stops with it. The next attempt keeps what was already downloaded.
set -eu

browser="$1"
retry="$(dirname "$0")/retry.sh"
playwright=./node_modules/.bin/playwright

# WebKit needs over 200 MB of packages, and the mirror is slow at times
"$retry" sudo env "PATH=$PATH" timeout -k 10 300 "$playwright" install-deps "$browser"

# This download hangs now and then
"$retry" timeout 180 "$playwright" install "$browser"
