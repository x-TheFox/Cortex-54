---
title: Uninstall
---
# Uninstall

1. If a broker account is connected, **flatten** or close positions you don't want left alone, then **Pause**.
2. Optional: on [your account](/account/), **Remove** this computer so the licence is free for another one.
3. Remove everything Savant keeps: **Settings → Data → Reset** (deletes the `.savant` folder: settings, journal, keys).
4. Remove the app:
   - **macOS**: quit Savant from the tray, then drag Savant from Applications to the Trash.
   - **Windows**: Settings → Apps → Installed apps → Savant → Uninstall.
   - **Linux**: delete the AppImage, or `sudo apt remove savant` / `sudo dnf remove savant`.
5. Optional: the app window keeps a small web cache of its own. To remove it too:
   - **macOS**: delete `~/Library/WebKit/com.savant.desktop`, `~/Library/Caches/com.savant.desktop` and
     `~/Library/Application Support/com.savant.desktop` if they exist.
   - **Windows**: delete `%LOCALAPPDATA%\com.savant.desktop` if it exists.
   - **Linux**: delete `~/.local/share/com.savant.desktop` and `~/.cache/com.savant.desktop` if they exist.

Reset also removes the background service (macOS `com.savant.daemon`, Linux `savant.service`, Windows logon task)
and the keychain item. Your broker account and your subscription are not touched.

Uninstalling doesn't cancel your subscription: do that on [your account](/account/).
