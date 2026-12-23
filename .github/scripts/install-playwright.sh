#!/bin/sh
# Installs a Playwright browser and the system packages it needs, retrying
# each part on its own. Run it from the folder that has Playwright installed.
#
# `playwright install --with-deps` under one `timeout` can't be retried: the
# apt-get it starts through sudo belongs to root, so a timeout running as the
# runner user can't stop it, and it keeps the dpkg lock for every retry.
#
# Usage: install-playwright.sh <browser>
set -eu

browser="$1"
retry="$(dirname "$0")/retry.sh"

# System packages, up to 220 MB from a mirror that is sometimes slow. The
# timeout runs as root so that it really stops apt-get and frees the lock.
# Packages already downloaded are kept for the next attempt, and
# `dpkg --configure -a` repairs an install that was cut off halfway.
# shellcheck disable=SC2016 # $1 is for the inner shell
"$retry" sudo -H env "PATH=$PATH" timeout --kill-after=30 600 \
	sh -c 'dpkg --configure -a && npx playwright install-deps "$1"' sh "$browser"

# The browser itself. This download hangs now and then.
"$retry" timeout --kill-after=10 180 npx playwright install "$browser"
