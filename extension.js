// Glance GNOME Shell Extension
// Google Calendar events + Meet notifications in the top bar.
// Requires GNOME 45+.

import GObject from 'gi://GObject';
import GLib    from 'gi://GLib';
import Gio     from 'gi://Gio';
import St      from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main       from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu  from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu  from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as Config     from 'resource:///org/gnome/shell/misc/config.js';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Storage  from './lib/storage.js';
import * as Calendar from './lib/calendar.js';
import { startOAuthFlow, fetchUserProfile } from './lib/oauth.js';

const _SHELL_MAJOR = parseInt(Config.PACKAGE_VERSION);

// ─── Timing constants ─────────────────────────────────────────────────────────

const POLL_CALENDAR_S  = 5 * 60;   // fetch events every 5 min
const CHECK_MEETINGS_S = 60;        // check notifications every 1 min
const CACHE_STALE_MS   = 10 * 60 * 1000;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function _formatTime(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}

function _getRelativeTime(iso) {
    const diff = new Date(iso).getTime() - Date.now();
    if (diff <= 0) return 'adesso';
    const mins = Math.round(diff / 60000);
    if (mins < 60) return `tra ${mins} min`;
    return `tra ${Math.round(mins / 60)}h`;
}

function _isUpcoming(event) {
    if (event.allDay || !event.meetLink) return false;
    const diff = new Date(event.start).getTime() - Date.now();
    return diff > 0 && diff < 15 * 60 * 1000;
}

function _isCurrent(event) {
    if (event.allDay) return false;
    const now = Date.now();
    return now >= new Date(event.start).getTime() && now <= new Date(event.end).getTime();
}

function _isPast(event) {
    if (event.allDay) return false;
    return Date.now() > new Date(event.end).getTime();
}

function _openUrl(url) {
    try { Gio.AppInfo.launch_default_for_uri(url, null); } catch (_) {}
}

// ─── Notification helper ──────────────────────────────────────────────────────

function _showNotification(title, body, actionLabel, actionCallback) {
    try {
        const icon = Gio.ThemedIcon.new('x-office-calendar-symbolic');
        let source, notification;

        if (_SHELL_MAJOR >= 46) {
            source = new MessageTray.Source({ title: 'Glance', icon });
            Main.messageTray.add(source);
            notification = _SHELL_MAJOR >= 47
                ? new MessageTray.Notification({ source, title, body })
                : new MessageTray.Notification(source, title, body);
        } else {
            source = new MessageTray.Source('Glance', 'x-office-calendar-symbolic');
            Main.messageTray.add(source);
            notification = new MessageTray.Notification(source, title, body);
            notification.setUrgency(MessageTray.Urgency.HIGH);
        }

        if (actionLabel && actionCallback)
            notification.addAction(actionLabel, actionCallback);

        if (_SHELL_MAJOR >= 46)
            source.addNotification(notification);
        else
            source.showNotification(notification);
    } catch (e) {
        console.error('[Glance] notification error:', e.message);
        try { Main.notify(title, body); } catch (_) {}
    }
}

// ─── GlanceIndicator ─────────────────────────────────────────────────────────

const GlanceIndicator = GObject.registerClass(
class GlanceIndicator extends PanelMenu.Button {

    _init(extension) {
        super._init(0.0, 'Glance');
        this._ext = extension;

        // ── Panel icon + badge ────────────────────────────────────────────────
        const box = new St.BoxLayout({ style_class: 'panel-status-menu-box' });

        this._icon = new St.Icon({
            icon_name:   'x-office-calendar-symbolic',
            style_class: 'system-status-icon',
        });
        box.add_child(this._icon);

        this._badge = new St.Label({
            text:        '',
            y_align:     Clutter.ActorAlign.CENTER,
            style_class: 'glance-badge',
        });
        this._badge.hide();
        box.add_child(this._badge);

        this.add_child(box);

        // ── Menu ──────────────────────────────────────────────────────────────
        this._buildMenu();

        // ── Timers ────────────────────────────────────────────────────────────
        this._calTimerId   = null;
        this._meetTimerId  = null;
        this._notifSource  = null;

        // Load immediately on first open, then start timers
        this._startTimers();
        this._refreshEvents().catch(e => console.error('[Glance]', e.message));
    }

    // ── Menu construction ─────────────────────────────────────────────────────

    _buildMenu() {
        // Header: date + refresh button
        const headerItem = new PopupMenu.PopupBaseMenuItem({ reactive: false });
        const headerBox  = new St.BoxLayout({ x_expand: true });

        this._headerLabel = new St.Label({
            style_class: 'glance-header-label',
            x_expand:    true,
        });
        this._updateHeaderLabel();
        headerBox.add_child(this._headerLabel);

        const refreshBtn = new St.Button({
            style_class: 'glance-icon-btn',
            child:       new St.Icon({ icon_name: 'view-refresh-symbolic', icon_size: 14 }),
        });
        refreshBtn.connectObject('clicked', () =>
            this._refreshEvents(true).catch(e => console.error('[Glance]', e.message)),
            this
        );
        headerBox.add_child(refreshBtn);
        headerItem.add_child(headerBox);
        this.menu.addMenuItem(headerItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Upcoming Meet section (hidden when empty)
        this._upcomingSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._upcomingSection);

        // Events section (scrollable)
        const scrollItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, style_class: 'glance-scroll-item' });
        this._scrollView = new St.ScrollView({
            style_class:         'glance-scroll',
            hscrollbar_policy:   St.PolicyType.NEVER,
            vscrollbar_policy:   St.PolicyType.AUTOMATIC,
            x_expand:            true,
        });
        this._eventsBox = new St.BoxLayout({
            vertical:    true,
            style_class: 'glance-events-box',
            x_expand:    true,
        });
        this._scrollView.set_child(this._eventsBox);
        scrollItem.add_child(this._scrollView);
        this.menu.addMenuItem(scrollItem);

        // Footer: last updated
        const footerItem = new PopupMenu.PopupBaseMenuItem({ reactive: false });
        this._footerLabel = new St.Label({
            text:        '',
            style_class: 'glance-footer',
            x_expand:    true,
        });
        footerItem.add_child(this._footerLabel);
        this.menu.addMenuItem(footerItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Settings / Login
        this._loginItem = new PopupMenu.PopupMenuItem('Accedi con Google');
        this._loginItem.connectObject('activate', () => this._doLogin(), this);
        this.menu.addMenuItem(this._loginItem);

        this._settingsItem = new PopupMenu.PopupMenuItem('Impostazioni');
        this._settingsItem.connectObject('activate', () => {
            this.menu.close();
            this._ext.openPreferences();
        }, this);
        this.menu.addMenuItem(this._settingsItem);

        this._updateLoginVisibility();
    }

    _updateHeaderLabel() {
        const now  = new Date();
        const days = ['Dom', 'Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab'];
        const mon  = ['gen','feb','mar','apr','mag','giu','lug','ago','set','ott','nov','dic'];
        if (this._headerLabel)
            this._headerLabel.text = `${days[now.getDay()]} ${now.getDate()} ${mon[now.getMonth()]}`;
    }

    _updateLoginVisibility() {
        const accounts = Storage.getAccounts();
        const loggedIn = accounts.length > 0;
        this._loginItem.visible    = !loggedIn;
        this._settingsItem.visible = loggedIn;
    }

    // ── Event rendering ───────────────────────────────────────────────────────

    _renderEvents(events) {
        this._eventsBox.destroy_all_children();
        this._upcomingSection.removeAll();
        this._updateHeaderLabel();

        const accounts = Storage.getAccounts();
        if (!accounts.length) {
            this._eventsBox.add_child(new St.Label({
                text:        'Nessun account collegato.',
                style_class: 'glance-empty',
            }));
            return;
        }

        // Upcoming meets (< 15 min) at the top
        const upcoming = events.filter(_isUpcoming);
        for (const event of upcoming) {
            const rel  = _getRelativeTime(event.start);
            const item = new PopupMenu.PopupMenuItem('');
            item.label.style_class = '';

            const box = new St.BoxLayout({ x_expand: true });
            const icon = new St.Icon({ icon_name: 'video-display-symbolic', icon_size: 14, style_class: 'glance-meet-icon' });
            const info = new St.BoxLayout({ vertical: true, x_expand: true });
            const title = new St.Label({ text: event.title, style_class: 'glance-upcoming-title' });
            const meta  = new St.Label({ text: `${_formatTime(event.start)} · ${rel}`, style_class: 'glance-upcoming-meta' });
            const btn   = new St.Button({ label: 'Entra', style_class: 'glance-join-btn' });

            info.add_child(title); info.add_child(meta);
            box.add_child(icon); box.add_child(info); box.add_child(btn);
            item.remove_child(item.label);
            item.add_child(box);

            const url = event.meetLink;
            item.connect('activate', () => { _openUrl(url); this.menu.close(); });
            btn.connectObject('clicked', () => { _openUrl(url); this.menu.close(); }, this);

            this._upcomingSection.addMenuItem(item);
        }

        if (upcoming.length)
            this._upcomingSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // All-day events
        const allDay = events.filter(e => e.allDay);
        for (const event of allDay) {
            const item = new PopupMenu.PopupBaseMenuItem({ reactive: false });
            const box  = new St.BoxLayout({ vertical: true, x_expand: true });
            box.add_child(new St.Label({ text: 'tutto il giorno', style_class: 'glance-allday-badge' }));
            box.add_child(new St.Label({ text: event.title, style_class: 'glance-event-title' }));
            item.add_child(box);
            this._eventsBox.add_child(item);
        }

        // Timed events
        const timed = events.filter(e => !e.allDay);
        if (!timed.length && !allDay.length) {
            this._eventsBox.add_child(new St.Label({
                text:        'Nessun evento oggi.',
                style_class: 'glance-empty',
            }));
        }

        for (const event of timed) {
            const current = _isCurrent(event);
            const past    = _isPast(event);
            const hasMeet = !!event.meetLink;

            const item = new PopupMenu.PopupBaseMenuItem({ reactive: hasMeet });
            item.style_class = [
                'glance-event-item',
                current ? 'current' : '',
                past    ? 'past'    : '',
            ].filter(Boolean).join(' ');

            const timeLabel = new St.Label({
                text:        _formatTime(event.start),
                style_class: 'glance-event-time',
                y_align:     Clutter.ActorAlign.START,
            });

            const contentBox = new St.BoxLayout({ vertical: true, x_expand: true });
            contentBox.add_child(new St.Label({ text: event.title, style_class: 'glance-event-title' }));

            const end = _formatTime(event.end);
            const meta = [
                _formatTime(event.start) + (end ? `–${end}` : ''),
                event.location,
                event.accountEmail,
            ].filter(Boolean).join(' · ');
            if (meta)
                contentBox.add_child(new St.Label({ text: meta, style_class: 'glance-event-meta' }));

            if (hasMeet)
                contentBox.add_child(new St.Label({ text: '▶ Entra nella call', style_class: 'glance-meet-link' }));

            item.add_child(timeLabel);
            item.add_child(contentBox);

            if (hasMeet) {
                const url = event.meetLink;
                item.connect('activate', () => { _openUrl(url); this.menu.close(); });
            }

            this._eventsBox.add_child(item);
        }
    }

    // ── Refresh / poll ────────────────────────────────────────────────────────

    async _refreshEvents(force = false) {
        const accounts = Storage.getAccounts();
        if (!accounts.length) {
            this._renderEvents([]);
            this._updateBadge(0);
            this._updateLoginVisibility();
            return;
        }

        let events;
        if (!force) {
            const { events: cached, updated } = Storage.getEventsCache();
            if (cached.length && updated && Date.now() - updated < CACHE_STALE_MS) {
                events = cached;
            }
        }

        if (!events) {
            try {
                events = await Calendar.fetchTodayEvents();
            } catch (e) {
                console.error('[Glance] fetchTodayEvents:', e.message);
                events = Storage.getEventsCache().events;
            }
        }

        this._renderEvents(events ?? []);
        this._updateLoginVisibility();
        this._footerLabel.text = `Aggiornato alle ${_formatTime(new Date().toISOString())}`;

        await this._checkMeetings(events ?? []);
    }

    async _checkMeetings(events) {
        const settings = Storage.getSettings();
        const notified  = Storage.getNotifiedEvents();

        const pending = Calendar.collectPendingNotifications(events, notified, settings);
        for (const { event, minutesLeft, notifyKey } of pending) {
            const account = event.accountEmail ? ` (${event.accountEmail})` : '';
            _showNotification(
                `Call tra ${minutesLeft} min`,
                `${event.title}${account}`,
                'Entra nella call',
                () => _openUrl(event.meetLink)
            );
            notified[notifyKey] = true;
        }
        if (pending.length)
            Storage.saveNotifiedEvents(notified);

        // Prune stale notification keys
        const validPrefixes = new Set(events.map(e => `${e.id}|`));
        let pruned = false;
        for (const key of Object.keys(notified)) {
            if (![...validPrefixes].some(p => key.startsWith(p))) {
                delete notified[key];
                pruned = true;
            }
        }
        if (pruned) Storage.saveNotifiedEvents(notified);

        // Update badge
        const { count } = Calendar.getUpcomingMeets(events);
        this._updateBadge(count);
    }

    _updateBadge(count) {
        if (count > 0) {
            this._badge.text = String(count);
            this._badge.show();
        } else {
            this._badge.hide();
        }
    }

    // ── Login ─────────────────────────────────────────────────────────────────

    async _doLogin() {
        this.menu.close();
        try {
            const params       = await startOAuthFlow();
            const accessToken  = params.access_token;
            const refreshToken = params.refresh_token ?? null;
            const expiresIn    = parseInt(params.expires_in ?? '3600', 10);

            const profile   = await fetchUserProfile(accessToken);
            const accountId = profile.sub ?? profile.email;
            if (!accountId) throw new Error('Account non identificabile');

            const accounts = Storage.getAccounts();
            const existing = accounts.find(a => a.id === accountId || a.email === profile.email);
            const merged   = {
                id:            accountId,
                email:         profile.email   ?? existing?.email   ?? 'Account Google',
                name:          profile.name    ?? existing?.name    ?? profile.email ?? 'Account Google',
                picture:       profile.picture ?? existing?.picture ?? null,
                access_token:  accessToken,
                refresh_token: refreshToken    ?? existing?.refresh_token ?? null,
                token_expiry:  Date.now() + expiresIn * 1000,
            };

            Storage.saveAccounts(
                existing
                    ? accounts.map(a => (a.id === existing.id ? merged : a))
                    : [...accounts, merged]
            );

            _showNotification(
                'Glance — Account collegato',
                `Accesso effettuato come ${merged.email}.`
            );
            await this._refreshEvents(true);
        } catch (e) {
            if (e.message?.includes('annullat') || e.message?.includes('cancel'))
                return; // user closed browser
            console.error('[Glance] login error:', e.message);
            _showNotification('Glance — Errore accesso', e.message);
        }
    }

    // ── Timers ────────────────────────────────────────────────────────────────

    _startTimers() {
        this._calTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, POLL_CALENDAR_S, () => {
                this._refreshEvents().catch(e => console.error('[Glance]', e.message));
                return GLib.SOURCE_CONTINUE;
            }
        );
        this._meetTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, CHECK_MEETINGS_S, () => {
                const { events } = Storage.getEventsCache();
                this._checkMeetings(events).catch(e => console.error('[Glance]', e.message));
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _clearTimers() {
        if (this._calTimerId)  { GLib.source_remove(this._calTimerId);  this._calTimerId  = null; }
        if (this._meetTimerId) { GLib.source_remove(this._meetTimerId); this._meetTimerId = null; }
    }

    // ── Destroy ───────────────────────────────────────────────────────────────

    _onDestroy() {
        this._clearTimers();
        super._onDestroy();
    }
});

// ─── Extension entry point ────────────────────────────────────────────────────

export default class GlanceExtension extends Extension {
    enable() {
        this._enabled = true;
        Storage.load().then(() => {
            if (!this._enabled) return;
            this._indicator = new GlanceIndicator(this);
            Main.panel.addToStatusArea(this.uuid, this._indicator);
        });
    }

    disable() {
        this._enabled = false;
        this._indicator?._clearTimers();
        this._indicator?.destroy();
        this._indicator = null;
    }
}
