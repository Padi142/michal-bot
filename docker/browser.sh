#!/bin/sh
# Starts Chromium as its own user. The bot runs as root, which Chromium's sandbox refuses, and the user that
# runs code for the bot (nobody) must not be able to look into the browser.
set -eu

for arg in "$@"; do
    case "$arg" in
        # Playwright creates this directory as root and deletes it afterwards.
        --user-data-dir=/tmp/*) chown -R browser:browser "${arg#--user-data-dir=}" ;;
    esac
done

exec setpriv --reuid=browser --regid=browser --clear-groups --no-new-privs /opt/browser/chromium "$@"
