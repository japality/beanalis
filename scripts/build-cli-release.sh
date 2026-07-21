#!/usr/bin/env bash
# Build BeanAlis CLI release tarball(s) for GitHub / self-hosted mirror.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/dist/releases}"
VERSION="$(node -p "require('$ROOT/apps/cli/package.json').version")"

echo "▶ Building BeanAlis CLI v${VERSION}..."
cd "$ROOT"
pnpm install --frozen-lockfile 2>/dev/null || pnpm install
pnpm build
pnpm --filter beanalis run bundle

STAGE="$OUT/stage"
rm -rf "$STAGE"
mkdir -p "$STAGE/bin" "$STAGE/lib" "$OUT"

cp "$ROOT/apps/cli/bin/beanalis" "$STAGE/bin/beanalis"
chmod +x "$STAGE/bin/beanalis"
cp "$ROOT/apps/cli/dist/beanalis.cjs" "$STAGE/lib/"
cp "$ROOT/apps/cli/dist/beanalis.cjs.map" "$STAGE/lib/" 2>/dev/null || true
cp "$ROOT/config/routing.config.yaml" "$STAGE/lib/routing.config.yaml"
echo "$VERSION" > "$STAGE/VERSION"

ARCHIVE="beanalis-cli-${VERSION}-universal.tar.gz"
tar -czf "$OUT/$ARCHIVE" -C "$STAGE" bin lib VERSION

# Per-OS archives (same payload today — Node runtime; keeps install script URLs stable)
for suffix in linux-x64 linux-arm64 darwin-x64 darwin-arm64; do
  cp "$OUT/$ARCHIVE" "$OUT/beanalis-cli-${VERSION}-${suffix}.tar.gz"
done

rm -rf "$STAGE"

echo ""
echo "✅ Release artifacts in $OUT/"
ls -lh "$OUT"/beanalis-cli-${VERSION}-*.tar.gz | awk '{print "   "$9" ("$5")"}'
echo ""
echo "Install locally:  ./scripts/install-cli.sh --local"
echo "Publish: upload dist/releases/*.tar.gz to GitHub Releases or your CDN"
