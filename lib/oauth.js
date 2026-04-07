// Glance GNOME — OAuth via Cloudflare Worker + local callback server.
//
// Initial login:
//   1. We bind a raw TCP socket on 127.0.0.1:CALLBACK_PORT.
//   2. We open the system browser at WORKER/auth?redirect_to=http://127.0.0.1:PORT/callback
//   3. The Cloudflare Worker drives the Google OAuth dance and eventually
//      redirects the browser to http://127.0.0.1:PORT/callback?access_token=...
//   4. Our socket reads the GET request, extracts the tokens, serves a
//      "you can close this tab" page, resolves the Promise.
//
// Token refresh (silent, no browser interaction):
//   We call WORKER/refresh with NO_REDIRECT so Soup stops at the 302 response
//   and we read the Location header directly to extract the new access_token.
//
// The Cloudflare Worker is unchanged from the Firefox extension — it already
// supports arbitrary redirect_to URLs.

import GLib from 'gi://GLib';
import Gio  from 'gi://Gio';
import Soup from 'gi://Soup';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async', 'send_and_read_finish');

const WORKER_BASE_URL  = 'https://glance-oauth.martorana.workers.dev';
const USERINFO_API     = 'https://www.googleapis.com/oauth2/v3/userinfo';
const OAUTH_TIMEOUT_S  = 120;

// GJS non espone URL globalmente — usiamo helper minimali.
function buildUrl(base, params) {
    const qs = Object.entries(params)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
    return `${base}?${qs}`;
}

function parseQueryString(urlOrPath) {
    const idx = urlOrPath.indexOf('?');
    if (idx === -1) return {};
    return Object.fromEntries(
        urlOrPath.slice(idx + 1).split('&').filter(Boolean).map(p => {
            const eq = p.indexOf('=');
            const k  = eq === -1 ? p : p.slice(0, eq);
            const v  = eq === -1 ? '' : p.slice(eq + 1);
            return [decodeURIComponent(k), decodeURIComponent(v)];
        })
    );
}

// ─── User profile ─────────────────────────────────────────────────────────────

export async function fetchUserProfile(accessToken) {
    const session = new Soup.Session();
    const msg = Soup.Message.new('GET', USERINFO_API);
    msg.get_request_headers().replace('Authorization', `Bearer ${accessToken}`);

    const bytes = await session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null);
    if (msg.get_status() !== 200)
        throw new Error(`Profilo non leggibile: HTTP ${msg.get_status()}`);

    return JSON.parse(new TextDecoder().decode(bytes.get_data()));
}

// ─── Token refresh (no browser) ───────────────────────────────────────────────

export async function refreshAccessToken(account) {
    const state        = Math.random().toString(36).slice(2);
    const fakeRedirect = 'http://127.0.0.1:19283/callback'; // porta arbitraria, non ascoltata

    const url = buildUrl(`${WORKER_BASE_URL}/refresh`, {
        refresh_token: account.refresh_token,
        redirect_to:   fakeRedirect,
        ext_state:     state,
    });

    const session = new Soup.Session();
    const msg = Soup.Message.new('GET', url);
    // Stop at the 302 — we want the Location header, not the final redirect target
    msg.flags = Soup.MessageFlags.NO_REDIRECT;

    await session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null);

    const status = msg.get_status();
    if (status !== 302 && status !== 301)
        throw new Error(`Refresh: risposta inattesa ${status}`);

    const location = msg.get_response_headers().get_one('Location');
    if (!location)
        throw new Error('Refresh: Location header assente');

    const params = parseQueryString(location);
    if (params.error)
        throw new Error(`Refresh fallito: ${params.error}`);
    if (params.state !== state)
        throw new Error('Refresh: state mismatch');

    return {
        access_token: params.access_token,
        expires_in:   parseInt(params.expires_in ?? '3600', 10),
    };
}

// ─── Initial OAuth flow (opens browser) ───────────────────────────────────────

export function startOAuthFlow() {
    return new Promise((resolve, reject) => {
        const state = Math.random().toString(36).slice(2);

        // ── Local callback socket ──────────────────────────────────────────────
        let socket    = null;
        let sourceId  = null;
        let timeoutId = null;
        let done      = false;

        const cleanup = () => {
            if (timeoutId !== null) { GLib.source_remove(timeoutId); timeoutId = null; }
            if (sourceId  !== null) { GLib.source_remove(sourceId);  sourceId  = null; }
            try { socket?.close(); } catch (_) {}
            socket = null;
        };

        const finish = (err, result) => {
            if (done) return;
            done = true;
            cleanup();
            err ? reject(err) : resolve(result);
        };

        let callbackPort;
        try {
            socket = Gio.Socket.new(Gio.SocketFamily.IPV4, Gio.SocketType.STREAM, Gio.SocketProtocol.TCP);
            socket.set_blocking(false);
            const addr = new Gio.InetSocketAddress({address: Gio.InetAddress.new_loopback(Gio.SocketFamily.IPV4), port: 0});
            socket.bind(addr, false);

            socket.listen();
            callbackPort = socket.get_local_address().get_port();
        } catch (e) {
            reject(new Error(`Impossibile aprire il server di callback: ${e.message}`));
            return;
        }

        const redirectTo = `http://127.0.0.1:${callbackPort}/callback`;

        sourceId = GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, socket.get_fd(), GLib.IOCondition.IN, () => {
            try {
                const conn = socket.accept(null);
                conn.set_blocking(true);
                const fd = conn.get_fd();

                // Read HTTP request (first 8 kB is more than enough for a GET request)
                const inStream = new Gio.UnixInputStream({ fd, close_fd: false });
                const reqBytes = inStream.read_bytes(8192, null);
                const request  = new TextDecoder().decode(reqBytes.get_data());

                // Parse: GET /callback?params HTTP/1.1
                const match = request.match(/^GET (\S+)/);

                // Serve "close the tab" page regardless of parse result
                const html = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Glance</title>' +
                    '<meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
                    '<body style="font-family:sans-serif;text-align:center;padding:80px 20px;background:#1e1e2e;color:#cdd6f4">' +
                    '<h2 style="color:#a6e3a1">✓ Accesso completato</h2>' +
                    '<p>Puoi chiudere questa scheda.</p>' +
                    '<script>setTimeout(()=>window.close(),2000)</script>' +
                    '</body></html>';
                const body = new TextEncoder().encode(html);
                const resp = new TextEncoder().encode(
                    `HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n` +
                    `Content-Length: ${body.byteLength}\r\nConnection: close\r\n\r\n`
                );
                const full = new Uint8Array(resp.byteLength + body.byteLength);
                full.set(resp); full.set(body, resp.byteLength);
                const outStream = new Gio.UnixOutputStream({ fd, close_fd: false });
                outStream.write_all(full, null);
                conn.close();

                if (!match) {
                    finish(new Error('Callback OAuth: request non riconosciuta'), null);
                    return GLib.SOURCE_REMOVE;
                }

                const params = parseQueryString(match[1]);

                if (params.error)
                    finish(new Error(params.error_description ?? params.error), null);
                else if (params.state !== state)
                    finish(new Error('OAuth: state mismatch (possibile CSRF)'), null);
                else
                    finish(null, params);

            } catch (e) {
                finish(e, null);
            }
            return GLib.SOURCE_REMOVE;
        });

        timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, OAUTH_TIMEOUT_S, () => {
            finish(new Error('Timeout: accesso non completato in 2 minuti.'), null);
            return GLib.SOURCE_REMOVE;
        });

        // ── Open browser ───────────────────────────────────────────────────────
        const authUrl = buildUrl(`${WORKER_BASE_URL}/auth`, {
            redirect_to: redirectTo,
            ext_state:   state,
        });

        try {
            Gio.AppInfo.launch_default_for_uri(authUrl, null);
        } catch (e) {
            finish(new Error(`Impossibile aprire il browser: ${e.message}`), null);
        }
    });
}
