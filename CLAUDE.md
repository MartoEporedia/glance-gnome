# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Glance is a GNOME Shell extension (UUID: `glance@martorana`) that shows Google Calendar events in the GNOME top bar and sends Google Meet notifications. Written in GJS (GNOME JavaScript), it requires no build step — all files are plain JavaScript run directly by the GNOME Shell runtime.

Supported GNOME versions: 45, 46, 47, 48.

## Development Workflow

**Install or reinstall the extension:**
```bash
./install.sh
gnome-extensions enable glance@martorana
```

**Reload after code changes (during development):**
```bash
./reset.sh
```
This script disables → removes → copies → re-enables the extension and kills any open prefs dialogs.

**Open preferences UI:**
```bash
gnome-extensions prefs glance@martorana
```

**View live logs (Wayland):**
```bash
journalctl -f | grep -i glance
```

**On X11, restart GNOME Shell without logging out:** `Alt+F2` → type `r` → Enter.

There is no build step, no package manager, and no automated test suite. Testing is manual via the GNOME Shell itself.

## Architecture

### Component Map

```
extension.js          — GlanceIndicator (PanelMenu.Button): panel icon, badge, popup menu, timers
prefs.js              — Preferences window (Accounts / Calendars / Notifications pages)
lib/storage.js        — Single-file JSON persistence (~/.local/share/glance-gnome/data.json)
lib/calendar.js       — Google Calendar API calls, token refresh, event/meeting helpers
lib/oauth.js          — OAuth login (local TCP callback server) and silent token refresh
```

### Key Patterns

**Periodic polling with caching:** Calendar events are fetched every `POLL_CALENDAR_S = 300s` and cached for `CACHE_STALE_MS = 600000ms` (10 min). Meeting notifications are checked every `CHECK_MEETINGS_S = 60s`.

**OAuth via local TCP socket:** Login opens the browser pointing to the Cloudflare Worker at `https://glance-oauth.martorana.workers.dev`. The worker runs the Google OAuth dance and redirects back to a local `127.0.0.1:<random_port>` callback where `oauth.js` reads the tokens from the GET request. Token refresh is silent (no browser) via the same worker's `/refresh` endpoint, extracting the new token from a 302 `Location` header.

**Multi-account + calendar selection:** Each Google account has its own OAuth tokens stored in `data.json`. The calendars page in prefs lets users enable/disable individual calendars per account.

**Notification deduplication:** `notified_events` in storage tracks which (event, offset) pairs have already triggered a system notification, preventing repeats across reloads.

**Meet-link detection:** `calendar.js` searches `hangoutLink`, conference entry points, and 13 regex patterns in description/location for Zoom, Teams, Webex, and other video platforms.

### Data Stored in `~/.local/share/glance-gnome/data.json`

- `accounts` — OAuth tokens, email, name, picture per account
- `events_cache` — Today's events + last fetch timestamp
- `notified_events` — Tracks already-sent notifications
- `settings` — `lead_minutes`, `count`, `interval_minutes`
- `selected_calendars` — Per-account enabled calendar IDs

### GNOME APIs Used

- `gi://Soup` — HTTP client for Calendar API and OAuth
- `gi://Gio` — File I/O, TCP socket (local OAuth callback)
- `gi://St`, `gi://Clutter` — Panel/menu UI widgets
- `gi://Gtk`, `gi://Adw` — Preferences window
- `resource:///org/gnome/shell/ui/panelMenu.js` — `PanelMenu.Button` base class
- `resource:///org/gnome/shell/ui/main.js` — `Main.notify()` for system notifications

### Installation Path

The extension installs to `~/.local/share/gnome-shell/extensions/glance@martorana`. The `install.sh` uses `rsync` excluding `.git`, `install.sh`, and markdown files.
