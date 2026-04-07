// Glance GNOME — Preferences window
// Opened via gnome-extensions-app or the panel button → Settings.
// Uses Adw (libadwaita) which ships with GNOME 42+.

import Adw  from 'gi://Adw';
import Gtk  from 'gi://Gtk';
import GLib from 'gi://GLib';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import * as Storage from './lib/storage.js';
import { startOAuthFlow, fetchUserProfile } from './lib/oauth.js';
import { fetchCalendarList } from './lib/calendar.js';

// ─── Helper ───────────────────────────────────────────────────────────────────

function _spin(min, max, value) {
    const btn = new Gtk.SpinButton({ valign: Gtk.Align.CENTER });
    btn.set_range(min, max);
    btn.set_increments(1, 5);
    btn.set_value(value);
    return btn;
}

// ─── Preferences ─────────────────────────────────────────────────────────────

export default class GlancePreferences extends ExtensionPreferences {

    async fillPreferencesWindow(window) {
        await Storage.load();
        window.set_default_size(560, 640);

        // ── Accounts page ────────────────────────────────────────────────────
        const accountsPage = new Adw.PreferencesPage({
            title:     'Account',
            icon_name: 'system-users-symbolic',
        });
        window.add(accountsPage);

        const accountsGroup = new Adw.PreferencesGroup({ title: 'Account Google collegati' });
        accountsPage.add(accountsGroup);

        this._accountsGroup = accountsGroup;
        this._window        = window;
        this._renderAccounts();

        const addRow = new Adw.ActionRow({ title: 'Aggiungi account' });
        const addBtn = new Gtk.Button({
            label:   'Accedi con Google',
            valign:  Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        });
        addBtn.connect('clicked', () => this._doAddAccount(addBtn));
        addRow.add_suffix(addBtn);
        addRow.set_activatable_widget(addBtn);
        accountsGroup.add(addRow);

        this._statusLabel = new Gtk.Label({ label: '', xalign: 0, wrap: true });
        accountsGroup.add(new Adw.ActionRow({ child: this._statusLabel }));

        // ── Calendars page ───────────────────────────────────────────────────
        const calPage = new Adw.PreferencesPage({
            title:     'Calendari',
            icon_name: 'x-office-calendar-symbolic',
        });
        window.add(calPage);
        this._calPage   = calPage;
        this._calGroups = [];
        this._calChecks = [];
        this._loadCalendars();

        // ── Notifications page ───────────────────────────────────────────────
        const notifPage = new Adw.PreferencesPage({
            title:     'Notifiche',
            icon_name: 'preferences-system-notifications-symbolic',
        });
        window.add(notifPage);

        const notifGroup = new Adw.PreferencesGroup({ title: 'Avvisi riunioni' });
        notifPage.add(notifGroup);

        const settings = Storage.getSettings();

        const leadRow = new Adw.ActionRow({
            title:    'Minuti di anticipo',
            subtitle: 'Prima chiamata: quanti minuti prima dell\'inizio',
        });
        this._leadSpin = _spin(1, 120, settings.lead_minutes);
        leadRow.add_suffix(this._leadSpin);
        notifGroup.add(leadRow);

        const countRow = new Adw.ActionRow({
            title:    'Numero di avvisi',
            subtitle: 'Quante notifiche inviare per ogni riunione',
        });
        this._countSpin = _spin(1, 10, settings.count);
        countRow.add_suffix(this._countSpin);
        notifGroup.add(countRow);

        const intervalRow = new Adw.ActionRow({
            title:    'Intervallo tra avvisi (min)',
            subtitle: 'Minuti tra una notifica e la successiva',
        });
        this._intervalSpin = _spin(1, 60, settings.interval_minutes);
        intervalRow.add_suffix(this._intervalSpin);
        notifGroup.add(intervalRow);

        const saveRow = new Adw.ActionRow();
        const saveBtn = new Gtk.Button({ label: 'Salva', valign: Gtk.Align.CENTER, css_classes: ['suggested-action'] });
        saveBtn.connect('clicked', () => this._saveSettings(saveBtn));
        saveRow.add_suffix(saveBtn);
        notifGroup.add(saveRow);

        window.connect('close-request', () => {
            if (this._calSaveTimer)   { GLib.source_remove(this._calSaveTimer);   this._calSaveTimer   = null; }
            if (this._notifSaveTimer) { GLib.source_remove(this._notifSaveTimer); this._notifSaveTimer = null; }
            this._statusLabel  = null;
            this._leadSpin     = null;
            this._countSpin    = null;
            this._intervalSpin = null;
        });
    }

    // ── Accounts ──────────────────────────────────────────────────────────────

    _renderAccounts() {
        // Remove old dynamic rows (all except the fixed "add" and status rows at the end)
        const accounts = Storage.getAccounts();
        // Remove all rows first, then re-add
        const children = [];
        let child = this._accountsGroup.get_first_child();
        while (child) {
            if (child._isAccountRow) children.push(child);
            child = child.get_next_sibling();
        }
        for (const c of children) this._accountsGroup.remove(c);

        for (const account of accounts) {
            const row = new Adw.ActionRow({
                title:    account.name  ?? account.email ?? 'Account Google',
                subtitle: account.email ?? '',
            });
            row._isAccountRow = true;

            const removeBtn = new Gtk.Button({
                icon_name:   'user-trash-symbolic',
                valign:      Gtk.Align.CENTER,
                css_classes: ['destructive-action', 'flat'],
                tooltip_text: 'Rimuovi account',
            });
            removeBtn.connect('clicked', () => {
                const next = Storage.getAccounts().filter(a => a.id !== account.id);
                Storage.saveAccounts(next);
                if (!next.length)
                    Storage.clearAll();
                this._renderAccounts();
                this._loadCalendars();
            });
            row.add_suffix(removeBtn);
            this._accountsGroup.add(row);
        }
    }

    async _doAddAccount(btn) {
        btn.sensitive = false;
        btn.label     = 'Apertura browser...';
        if (this._statusLabel) this._statusLabel.label = '';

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
                email:         profile.email   ?? existing?.email   ?? '',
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
            this._renderAccounts();
            this._loadCalendars();
            if (this._statusLabel) this._statusLabel.label = `✓ Account ${merged.email} collegato.`;
        } catch (e) {
            if (this._statusLabel) this._statusLabel.label = `Errore: ${e.message}`;
            console.error('[Glance prefs]', e.message);
        } finally {
            btn.sensitive = true;
            btn.label     = 'Accedi con Google';
        }
    }

    // ── Calendar selection ────────────────────────────────────────────────────

    async _loadCalendars() {
        // Remove previously created groups
        for (const g of this._calGroups) this._calPage.remove(g);
        this._calGroups = [];
        this._calChecks = [];

        const accounts = Storage.getAccounts();

        const statusGroup = new Adw.PreferencesGroup();
        this._calPage.add(statusGroup);
        this._calGroups.push(statusGroup);
        const statusRow = new Adw.ActionRow({
            title: accounts.length ? 'Caricamento calendari…' : 'Nessun account collegato.',
        });
        statusGroup.add(statusRow);

        if (!accounts.length) return;

        const selected = Storage.getSelectedCalendars();
        let anyCalendar = false;

        for (const account of accounts) {
            let calendars;
            try { calendars = await fetchCalendarList(account); }
            catch (_) { calendars = []; }
            if (!calendars.length) continue;
            anyCalendar = true;

            const group = new Adw.PreferencesGroup({ title: account.email ?? account.name });
            this._calPage.add(group);
            this._calGroups.push(group);

            const accountSelected = selected[account.id] ?? [];
            for (const cal of calendars) {
                const checked = accountSelected.length === 0 ? cal.primary : accountSelected.includes(cal.id);
                const row = new Adw.ActionRow({
                    title:    cal.name + (cal.primary ? ' ★' : ''),
                    subtitle: cal.id === account.email ? '' : cal.id,
                });
                const check = new Gtk.CheckButton({ active: checked, valign: Gtk.Align.CENTER });
                row.add_suffix(check);
                row.set_activatable_widget(check);
                group.add(row);
                this._calChecks.push({ accountId: account.id, calendarId: cal.id, check });
            }
        }

        // Remove loading row
        this._calPage.remove(statusGroup);
        this._calGroups.shift();

        if (!anyCalendar) {
            const ng = new Adw.PreferencesGroup();
            ng.add(new Adw.ActionRow({ title: 'Nessun calendario trovato.' }));
            this._calPage.add(ng);
            this._calGroups.push(ng);
            return;
        }

        // Save button
        const saveGroup = new Adw.PreferencesGroup();
        this._calPage.add(saveGroup);
        this._calGroups.push(saveGroup);
        const saveRow = new Adw.ActionRow();
        const saveBtn = new Gtk.Button({ label: 'Salva', valign: Gtk.Align.CENTER, css_classes: ['suggested-action'] });
        saveBtn.connect('clicked', () => this._saveCalendars(saveBtn));
        saveRow.add_suffix(saveBtn);
        saveGroup.add(saveRow);
    }

    _saveCalendars(btn) {
        const selected = {};
        for (const { accountId, calendarId, check } of this._calChecks) {
            if (!selected[accountId]) selected[accountId] = [];
            if (check.active) selected[accountId].push(calendarId);
        }
        Storage.saveSelectedCalendars(selected);
        btn.label = '✓ Salvato';
        if (this._calSaveTimer) GLib.source_remove(this._calSaveTimer);
        this._calSaveTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            btn.label = 'Salva';
            this._calSaveTimer = null;
            return GLib.SOURCE_REMOVE;
        });
    }

    // ── Notification settings ─────────────────────────────────────────────────

    _saveSettings(btn) {
        Storage.saveSettings({
            lead_minutes:     this._leadSpin.get_value_as_int(),
            count:            this._countSpin.get_value_as_int(),
            interval_minutes: this._intervalSpin.get_value_as_int(),
        });
        btn.label = '✓ Salvato';
        if (this._notifSaveTimer) GLib.source_remove(this._notifSaveTimer);
        this._notifSaveTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            btn.label = 'Salva';
            this._notifSaveTimer = null;
            return GLib.SOURCE_REMOVE;
        });
    }
}
