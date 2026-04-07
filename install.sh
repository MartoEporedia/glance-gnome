#!/usr/bin/env bash
# Install the Glance GNOME extension into the user's extension directory.
# Run from the glance-gnome/ directory.

set -e

UUID="glance@martorana"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

echo "Installing Glance GNOME extension..."
mkdir -p "$DEST"

rsync -a --exclude='.git' --exclude='install.sh' --exclude='*.md' . "$DEST/"

glib-compile-schemas "$DEST/schemas/"

echo ""
echo "✓ Installed to $DEST"
echo ""
echo "Next steps:"
echo "  1. Restart GNOME Shell:"
echo "       • On X11:    press Alt+F2, type 'r', press Enter"
echo "       • On Wayland: log out and back in"
echo "  2. Enable the extension:"
echo "       gnome-extensions enable $UUID"
echo "  3. Click the calendar icon in the top bar and log in with Google."
echo ""
echo "To open preferences:"
echo "  gnome-extensions prefs $UUID"
