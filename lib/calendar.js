// Glance GNOME — Google Calendar API + meet-link detection.
// Ported 1:1 from the Firefox extension's background/worker.js logic.

import GLib from 'gi://GLib';
import Gio  from 'gi://Gio';
import Soup from 'gi://Soup';

import * as Storage from './storage.js';
import { refreshAccessToken, fetchUserProfile } from './oauth.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async', 'send_and_read_finish');

const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';

// Shared session — one per extension lifetime
const _session = new Soup.Session();

// ─── HTTP helper ──────────────────────────────────────────────────────────────

async function _get(url, token) {
    const msg = Soup.Message.new('GET', url);
    msg.get_request_headers().replace('Authorization', `Bearer ${token}`);

    const bytes = await _session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null);
    const status = msg.get_status();

    const err = Object.assign(new Error(`HTTP ${status}`), { httpStatus: status });
    if (status < 200 || status >= 300) throw err;

    return JSON.parse(new TextDecoder().decode(bytes.get_data()));
}

// ─── Token management ─────────────────────────────────────────────────────────

export async function getAccountAccessToken(account) {
    // Still valid with 5-minute buffer
    if (account.access_token && account.token_expiry &&
        Date.now() < account.token_expiry - 5 * 60 * 1000)
        return account.access_token;

    if (!account.refresh_token) return null;

    try {
        const { access_token, expires_in } = await refreshAccessToken(account);

        const accounts = Storage.getAccounts();
        Storage.saveAccounts(accounts.map(a =>
            a.id !== account.id ? a : {
                ...a,
                access_token,
                token_expiry: Date.now() + expires_in * 1000,
            }
        ));
        return access_token;
    } catch (e) {
        console.error(`[Glance] refresh fallito per ${account.email ?? account.id}:`, e.message);
        return null;
    }
}

// ─── Calendar list ────────────────────────────────────────────────────────────

export async function fetchCalendarList(account) {
    const token = await getAccountAccessToken(account);
    if (!token) return [];

    try {
        const data = await _get(
            `${CALENDAR_API}/users/me/calendarList?minAccessRole=reader`, token
        );
        return (data.items ?? []).map(c => ({
            id:      c.id,
            name:    c.summary ?? c.id,
            color:   c.backgroundColor ?? null,
            primary: !!c.primary,
        }));
    } catch (_) {
        return [];
    }
}

// ─── Meet-link extraction ─────────────────────────────────────────────────────

const MEETING_PATTERNS = [
    /https:\/\/meet\.google\.com\/[a-z0-9-]+/i,
    /https:\/\/[\w-]+\.zoom\.us\/j\/\d+[^\s<"]*/i,
    /https:\/\/zoom\.us\/j\/\d+[^\s<"]*/i,
    /https:\/\/teams\.microsoft\.com\/l\/meetup-join\/[^\s<"]*/i,
    /https:\/\/teams\.live\.com\/meet\/[^\s<"]*/i,
    /https:\/\/[\w-]+\.webex\.com\/(?:meet|join)\/[^\s<"]*/i,
    /https:\/\/webex\.com\/meet\/[^\s<"]*/i,
    /https:\/\/gotomeet\.me\/[^\s<"]*/i,
    /https:\/\/global\.gotomeeting\.com\/join\/\d+[^\s<"]*/i,
    /https:\/\/meet\.jit\.si\/[^\s<"]*/i,
    /https:\/\/whereby\.com\/[^\s<"]*/i,
    /https:\/\/bluejeans\.com\/\d+[^\s<"]*/i,
    /https:\/\/app\.chime\.aws\/meetings\/[^\s<"]*/i,
];

export function extractMeetLink(event) {
    if (event.hangoutLink) return event.hangoutLink;

    if (event.conferenceData?.entryPoints) {
        const video = event.conferenceData.entryPoints.find(e => e.entryPointType === 'video');
        if (video) return video.uri;
    }

    const text = (event.description ?? '') + ' ' + (event.location ?? '');
    for (const pattern of MEETING_PATTERNS) {
        const match = text.match(pattern);
        if (match) return match[0];
    }
    return null;
}

// ─── Today's events ───────────────────────────────────────────────────────────

export async function fetchTodayEvents() {
    const accounts = Storage.getAccounts();
    if (!accounts.length) return [];

    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const endOfDay   = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59);

    const params = Object.entries({
        timeMin:               startOfDay.toISOString(),
        timeMax:               endOfDay.toISOString(),
        conferenceDataVersion: '1',
        singleEvents:          'true',
        orderBy:               'startTime',
        maxResults:            '50',
    }).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

    const selectedCalendars = Storage.getSelectedCalendars();
    const merged = [];
    const seen   = new Set();

    for (const account of accounts) {
        const token = await getAccountAccessToken(account);
        if (!token) continue;

        const accountSelected = selectedCalendars[account.id];
        const calendarIds = (!accountSelected || accountSelected.length === 0)
            ? ['primary']
            : accountSelected;

        for (const calId of calendarIds) {
            const url = `${CALENDAR_API}/calendars/${encodeURIComponent(calId)}/events?${params}`;
            let data;
            try {
                data = await _get(url, token);
            } catch (e) {
                if (e.httpStatus === 401) {
                    // Invalidate token so next cycle tries a refresh
                    Storage.saveAccounts(Storage.getAccounts().map(a =>
                        a.id !== account.id ? a : { ...a, access_token: null, token_expiry: null }
                    ));
                }
                continue;
            }

            for (const e of (data.items ?? [])) {
                const uid = `${account.id}:${e.id}`;
                if (seen.has(uid)) continue;
                seen.add(uid);
                merged.push({
                    id:           uid,
                    eventId:      e.id,
                    accountId:    account.id,
                    accountEmail: account.email  ?? null,
                    accountName:  account.name   ?? null,
                    title:        e.summary      ?? '(Senza titolo)',
                    start:        e.start?.dateTime ?? e.start?.date,
                    end:          e.end?.dateTime   ?? e.end?.date,
                    meetLink:     extractMeetLink(e),
                    allDay:       !e.start?.dateTime,
                    color:        e.colorId      ?? null,
                    location:     e.location     ?? null,
                });
            }
        }
    }

    merged.sort((a, b) =>
        (a.start ? new Date(a.start).getTime() : 0) -
        (b.start ? new Date(b.start).getTime() : 0)
    );

    Storage.saveEventsCache(merged);
    return merged;
}

// ─── Notification scheduling ──────────────────────────────────────────────────

export function buildNotificationOffsets(settings) {
    const offsets = [];
    for (let i = 0; i < settings.count; i++) {
        const offset = settings.lead_minutes - i * settings.interval_minutes;
        if (offset > 0) offsets.push(offset);
    }
    return [...new Set(offsets)].sort((a, b) => b - a);
}

// Returns array of { event, minutesLeft, notifyKey } for events that need a
// notification right now and haven't been notified yet.
export function collectPendingNotifications(events, notified, settings) {
    const offsets = buildNotificationOffsets(settings);
    const now     = Date.now();
    const pending = [];

    for (const event of events) {
        if (!event.start || event.allDay || !event.meetLink) continue;

        const startTime  = new Date(event.start).getTime();
        const timeUntil  = startTime - now;
        if (timeUntil <= 0) continue;

        for (const offsetMin of offsets) {
            const threshold = offsetMin * 60 * 1000;
            const notifyKey = `${event.id}|${offsetMin}`;
            if (timeUntil <= threshold && !notified[notifyKey]) {
                pending.push({
                    event,
                    minutesLeft: Math.max(1, Math.round(timeUntil / 60000)),
                    notifyKey,
                });
            }
        }
    }

    return pending;
}

// Returns upcoming meet count and next upcoming event (< 15 min)
export function getUpcomingMeets(events) {
    const now  = Date.now();
    let count  = 0;
    let next   = null;

    for (const event of events) {
        if (!event.start || event.allDay) continue;
        const startTime = new Date(event.start).getTime();
        const diff      = startTime - now;
        if (diff > 0 && diff < 15 * 60 * 1000) {
            count++;
            if (!next || startTime < new Date(next.start).getTime())
                next = event;
        }
    }
    return { count, next };
}
