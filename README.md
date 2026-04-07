# Glance - GNOME Shell Extension

**Google Calendar events and Meet notifications in the GNOME top bar**

A GNOME Shell extension that displays your Google Calendar events directly in the top bar and sends notifications for Google Meet links.

## Features

- Shows today's events in the GNOME top bar with time and title
- Auto-detects Google Meet, Zoom, Teams, Webex, and other video conference links
- Sends desktop notifications before meetings start (configurable lead time)
- Supports multiple Google accounts
- Per-calendar visibility control
- Periodic polling with intelligent caching
- Secure OAuth authentication via local callback

## Screenshots

*Add screenshots here*

## Installation

### From GNOME Extensions (recommended)

*Coming soon...*

### Manual Installation

1. Clone or download this repository
2. Run the install script:

   ```bash
   ./install.sh
   ```

3. Enable the extension:

   ```bash
   gnome-extensions enable glance@martorana
   ```

4. Restart GNOME Shell:
   - X11: Press `Alt+F2`, type `r`, press Enter
   - Wayland: Log out and log back in

5. Click the calendar icon in the top bar to log in with your Google account

## Requirements

- GNOME Shell 45, 46, 47, or 48
- Internet connection
- Google account with Calendar enabled

## Configuration

Open the preferences with:

```bash
gnome-extensions prefs glance@martorana
```

Or click the gear icon in the extension's menu.

### Settings

- **Lead time**: Minutes before meeting to show notification
- **Event count**: Number of events to display in the panel
- **Refresh interval**: How often to check for new events (in minutes)

## Supported Meeting Services

The extension automatically detects links for:

- Google Meet (primary integration)
- Zoom
- Microsoft Teams
- Webex
- Jitsi
- BlueJeans
- GoToMeeting
- Amazon Chime
- 7 more platforms via custom regex patterns

## Development

See [CLAUDE.md](CLAUDE.md) for development instructions, architecture details, and troubleshooting.

### Contributions

Contributions are welcome! Please feel free to submit a Pull Request.

## License

MIT - see [LICENSE](LICENSE) file for details.

## Privacy

- OAuth tokens are stored locally in `~/.local/share/glance-gnome/data.json`
- Only calendar data is accessed; no other Google services are used
- Token refresh happens silently via a Cloudflare Worker proxy
- No data is sent to third-party servers except Google's APIs via the worker

## Disclaimer

This is an unofficial extension and is not affiliated with or endorsed by GNOME or Google. Use at your own risk.
