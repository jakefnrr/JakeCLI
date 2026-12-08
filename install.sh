#!/bin/sh
# jake installer — needs only curl, tar, and sh. No sudo, no brew, no npm.
# Installs a user-space Node.js into ~/.jake and the `jake` command into ~/.jake/bin.
set -eu

PREFIX="$HOME/.jake"
REPO_RAW="https://raw.githubusercontent.com/jakefnrr/JakeCLI/main"
ARCH="$(uname -m)"

case "$ARCH" in
  arm64|x86_64) ;;
  *) echo "unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

echo "→ Installing jake into $PREFIX"
mkdir -p "$PREFIX/bin"

# --- Node.js (user-space, latest v22 LTS) ---
if [ ! -x "$PREFIX/node/bin/node" ]; then
  echo "→ Downloading Node.js..."
  BASE="https://nodejs.org/dist/latest-v22.x"
  FILE="$(curl -fsSL "$BASE/" | grep -o "node-v[0-9.]*-darwin-$ARCH.tar.gz" | head -1)"
  if [ -z "$FILE" ]; then echo "could not find Node.js build for $ARCH" >&2; exit 1; fi
  TMP="$(mktemp -d)"
  curl -fsSL "$BASE/$FILE" | tar -xz -C "$TMP"
  mv "$TMP"/node-v* "$PREFIX/node"
  rm -rf "$TMP"
  ln -sf "$PREFIX/node/bin/node" "$PREFIX/bin/node"
  ln -sf "$PREFIX/node/bin/npm" "$PREFIX/bin/npm" 2>/dev/null || true
  ln -sf "$PREFIX/node/bin/npx" "$PREFIX/bin/npx" 2>/dev/null || true
else
  echo "→ Node.js already installed"
fi

# --- jake CLI ---
echo "→ Installing jake..."
curl -fsSL "$REPO_RAW/jake.mjs" -o "$PREFIX/bin/jake"
chmod +x "$PREFIX/bin/jake"

# --- PATH ---
LINE='export PATH="$HOME/.jake/bin:$PATH"'
for RC in "$HOME/.zshrc" "$HOME/.bashrc"; do
  [ -f "$RC" ] || continue
  grep -q '.jake/bin' "$RC" || echo "$LINE" >> "$RC"
done
echo ""
echo "✓ Done. Now run:"
echo "    export PATH=\"\$HOME/.jake/bin:\$PATH\""
echo "    jake"
echo ""
echo "(The PATH line was also added to your shell rc file for next time.)"
