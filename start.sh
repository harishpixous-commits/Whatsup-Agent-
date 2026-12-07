#!/bin/sh
# WhatsApp AI Agent - one-command setup + start (Mac/Linux)
cd "$(dirname "$0")"
node scripts/setup.mjs || exit 1
exec npm start
