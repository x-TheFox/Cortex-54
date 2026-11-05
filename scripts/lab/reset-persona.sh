#!/bin/bash
# Clean slate for a first-time-buyer persona on this Mac (audit §0.13). Never deletes data it didn't create: existing
# Savant homes are MOVED to ~/.savant-audit/persona-backups/<timestamp>/ (restore by moving them back).
#   scripts/lab/reset-persona.sh [--dmg path/to/Savant.dmg] [--keep-app]
# Steps: quit Savant; unload/remove the background service (com.savant.daemon, legacy com.cortex54.daemon); move
# ~/.savant and legacy ~/.cortex54 aside; remove the app's WebKit/cache/preferences/saved state; delete Savant keychain
# items (services "savant" and legacy "cortex54"); remove /Applications/Savant.app (unless --keep-app); re-apply the
# quarantine attribute to the downloaded DMG so Gatekeeper treats it like a fresh browser download.
set -uo pipefail
ts=$(date +%Y%m%d-%H%M%S)
bk=~/.savant-audit/persona-backups/$ts
dmg=""; keep_app=0
while [ $# -gt 0 ]; do case $1 in --dmg) dmg=$2; shift 2;; --keep-app) keep_app=1; shift;; *) echo "unknown $1"; exit 2;; esac; done
log() { echo "reset-persona: $*"; }

osascript -e 'tell application "Savant" to quit' >/dev/null 2>&1 || true
pkill -f "Savant.app/Contents/MacOS" 2>/dev/null || true
pkill -f "cortexd.mjs" 2>/dev/null || true
for label in com.savant.daemon com.cortex54.daemon; do
  launchctl bootout "gui/$(id -u)/$label" >/dev/null 2>&1 && log "unloaded $label"
  f=~/Library/LaunchAgents/$label.plist
  if [ -f "$f" ]; then mkdir -p "$bk"; mv "$f" "$bk/"; log "moved $f"; fi
done
for h in ~/.savant ~/.cortex54; do
  if [ -e "$h" ]; then mkdir -p "$bk"; mv "$h" "$bk/"; log "moved $h → $bk/"; fi
done
for p in ~/Library/WebKit/com.savant.desktop ~/Library/Caches/com.savant.desktop ~/Library/Application\ Support/com.savant.desktop \
         ~/Library/Saved\ Application\ State/com.savant.desktop.savedState ~/Library/Preferences/com.savant.desktop.plist \
         ~/Library/HTTPStorages/com.savant.desktop ~/Library/Logs/com.savant.desktop; do
  if [ -e "$p" ]; then rm -rf "$p"; log "removed $p"; fi
done
for svc in savant cortex54; do
  while security delete-generic-password -s "$svc" >/dev/null 2>&1; do log "deleted a keychain item ($svc)"; done
done
if [ "$keep_app" = 0 ] && [ -d /Applications/Savant.app ]; then rm -rf /Applications/Savant.app; log "removed /Applications/Savant.app"; fi
if [ -n "$dmg" ] && [ -f "$dmg" ]; then
  xattr -w com.apple.quarantine "0083;$(printf %x "$(date +%s)");Chrome;" "$dmg" && log "quarantined $dmg"
fi
log "done (backups, if any: $bk)"
