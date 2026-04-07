// Glance GNOME — persistent storage via a single JSON file.
// All data (accounts with tokens, events cache, settings) lives in
// ~/.local/share/glance-gnome/data.json
//
// Tokens are stored in plain JSON (no libsecret) — acceptable for a personal
// extension, but worth upgrading to Secret.Service in the future.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const DATA_DIR  = GLib.build_filenamev([GLib.get_user_data_dir(), 'glance-gnome']);
const DATA_FILE = GLib.build_filenamev([DATA_DIR, 'data.json']);

// ─── Internal helpers ─────────────────────────────────────────────────────────

// In-memory cache — populated by load(), updated on every write.
// Eliminates repeated disk reads; writes are async so the main loop is not blocked.
let _cache = null;

function _ensureDir() {
    const dir = Gio.File.new_for_path(DATA_DIR);
    if (!dir.query_exists(null))
        dir.make_directory_with_parents(null);
}

// Call once at extension enable() before first storage access.
export function load() {
    return new Promise(resolve => {
        const file = Gio.File.new_for_path(DATA_FILE);
        file.load_contents_async(null, (_file, res) => {
            try {
                const [, contents] = _file.load_contents_finish(res);
                _cache = JSON.parse(new TextDecoder().decode(contents));
            } catch (_) {
                _cache = {};
            }
            resolve();
        });
    });
}

function _read() {
    return _cache ?? {};
}

function _write(data) {
    _cache = data;
    _ensureDir();
    const file  = Gio.File.new_for_path(DATA_FILE);
    const bytes = new TextEncoder().encode(JSON.stringify(data, null, 2));
    file.replace_contents_async(
        bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null,
        (obj, res) => {
            try { obj.replace_contents_finish(res); }
            catch (e) { console.error('[Glance] Storage write error:', e.message); }
        }
    );
}

// ─── Accounts ─────────────────────────────────────────────────────────────────

export function getAccounts() {
    return _read().accounts ?? [];
}

export function saveAccounts(accounts) {
    const data = _read();
    data.accounts = accounts;
    _write(data);
}

// ─── Events cache ─────────────────────────────────────────────────────────────

export function getEventsCache() {
    const data = _read();
    return {
        events:  data.events_cache   ?? [],
        updated: data.events_updated ?? null,
    };
}

export function saveEventsCache(events) {
    const data = _read();
    data.events_cache   = events;
    data.events_updated = Date.now();
    _write(data);
}

// ─── Notified events ──────────────────────────────────────────────────────────

export function getNotifiedEvents() {
    return _read().notified_events ?? {};
}

export function saveNotifiedEvents(notified) {
    const data = _read();
    data.notified_events = notified;
    _write(data);
}

// ─── Notification settings ────────────────────────────────────────────────────

const DEFAULTS = { lead_minutes: 10, count: 2, interval_minutes: 5 };

export function getSettings() {
    const s = _read().settings ?? {};
    return {
        lead_minutes:     Math.min(120, Math.max(1, Number(s.lead_minutes)     || DEFAULTS.lead_minutes)),
        count:            Math.min(20,  Math.max(1, Number(s.count)            || DEFAULTS.count)),
        interval_minutes: Math.min(60,  Math.max(1, Number(s.interval_minutes) || DEFAULTS.interval_minutes)),
    };
}

export function saveSettings(settings) {
    const data = _read();
    data.settings = settings;
    _write(data);
}

// ─── Calendar selection ───────────────────────────────────────────────────────

export function getSelectedCalendars() {
    return _read().selected_calendars ?? {};
}

export function saveSelectedCalendars(selected) {
    const data = _read();
    data.selected_calendars = selected;
    _write(data);
}

// ─── Full reset ───────────────────────────────────────────────────────────────

export function clearAll() {
    try {
        Gio.File.new_for_path(DATA_FILE).delete(null);
    } catch (_) {}
}
