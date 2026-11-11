# Windows hand test

Merged from the audit's Windows plan and the junior's detailed Windows test plan. Every release also runs the automatic
`windows-smoke` job (release workflow): silent install, first launch, `/health` on 127.0.0.1:8754, quit, uninstall,
residue list; publishing waits for it. This hand test covers what a CI runner can't. Record time, dialogs and anything
confusing per step; screenshots go in the release PR (no keys or account numbers in them).

## Machines
| Case | Why |
|---|---|
| Windows 11 x64, admin | the main path |
| Windows 11, standard (non-admin) user | per-user install; the updater can't write to Program Files |
| Windows 10 22H2 without current WebView2 (also offline) | Tauri needs WebView2; the NSIS installer should bootstrap it |
| Windows 11 in S mode | the .exe/.msi must fail with a clear message |
| Windows on ARM | no native build: x64 emulation and the bundled Node must work |
| Documents and Desktop redirected to OneDrive | the home and backup paths |

## 1. Customer journey
1. Download from getsavant.pro (Download the demo / Install). Count SmartScreen dialogs ("Windows protected your PC"
   → More info → Run anyway); note any Defender scan or quarantine of `node.exe` or the brain bundle.
2. Install as a standard user. First launch: tray icon, the paced opening, the terms, setup.
3. Device sign-in (getsavant.pro/activate shows when it was requested), licence activation.
4. Demo cockpit; then paper keys; first pulse; the engine card at the end of setup.
5. Tray: kill switch and re-arm; close the window (keeps running in the tray); quit (the brain stops too).
6. Help → Report a problem (the preview has no keys, balances or your user name) and Contact us.

## 2. Installers
- NSIS per-user (default) vs MSI per-machine; check the binary layout and that a modified brain bundle refuses to start.
- MSIX (ADR-079): sideload (developer mode or a trusted certificate: count the steps); the in-app updater stays off
  and the tray says to install the next MSIX; in-place upgrade.

## 3. SmartScreen, Defender, Smart App Control
Mark-of-the-Web on the download; More info → Run anyway; second run of the same file; MSI under SmartScreen; Defender
real-time scan and any false positive; Smart App Control blocking unsigned code (record the message). Windows code
signing is deferred (ADR-118), so these warnings are expected; record exactly what a buyer sees.

## 4. Updater
Serve a test `latest.json` from a local server and point a test build at it: normal update; bad signature (must
refuse); downgrade (must ignore); interrupted download; no network; update with open paper positions (stops survive at
the broker); update with an expired licence; MSIX (suppressed).

## 5. Keys
Credential Manager / DPAPI holds the keys, not `config.json`; `savant keychain off` moves them back; another Windows
user can't read them; Reset removes them.

## 6. Paths and network
`%USERPROFILE%\.savant` home; `SAVANT_HOME` with spaces and non-ASCII letters; paths over 260 characters (deep OneDrive);
backups to an "online only" OneDrive folder; the brain listens on loopback only; no firewall prompt unless phone access
is turned on.

## 7. Sleep and wake
Close the lid during a pulse; long Modern Standby; network reconnect. After wake, stale quotes hold new trades until
fresh data arrives (fail closed).

## 8. Two copies
Start a second copy with the same home (must refuse or join the first); quit the first (the brain stops); two homes on
two ports; the same port twice (clear error).

## 9. Uninstall residue
Uninstall from Settings → Apps. List what remains: `%LOCALAPPDATA%\Programs\Savant`, `%LOCALAPPDATA%` and `%APPDATA%`
`com.savant.desktop`, `%USERPROFILE%\.savant` (kept on purpose: journal and keys until Reset), Credential Manager
entries, the `Savant` scheduled task, Startup entries, Start menu, registry (HKCU\Software\Savant and the uninstall key).

## 10. WebView2
Missing, corrupted or outdated WebView2: the bootstrapper runs or a clear message appears.

## 11. Accessibility
NVDA and Narrator through the opening, terms, setup, the cockpit, settings and the kill switch; keyboard only; high
contrast mode.
