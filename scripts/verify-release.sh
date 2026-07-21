#!/usr/bin/env bash
# Pre-release verification — run before tagging a public release.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "╔══════════════════════════════════════════╗"
echo "║   BeanAlis release verification         ║"
echo "╚══════════════════════════════════════════╝"

fail=0
ok() { echo "✓ $1"; }
bad() { echo "✗ $1"; fail=1; }

# Secrets
if git ls-files --error-unmatch .env key.txt 2>/dev/null; then
  bad "Secrets tracked in git (.env or key.txt)"
else
  ok "No .env/key.txt in git index"
fi

# Required public files
for f in LICENSE NOTICE README.md CONTRIBUTING.md SECURITY.md CHANGELOG.md .env.example; do
  [[ -f "$f" ]] && ok "$f" || bad "Missing $f"
done

# Build & test
echo ""
echo "▶ pnpm build..."
pnpm build

echo "▶ pnpm test..."
pnpm test

echo "▶ pnpm compliance..."
pnpm compliance

echo "▶ CLI bundle..."
pnpm --filter beanalis run bundle

echo "▶ CLI release pack..."
bash scripts/build-cli-release.sh dist/releases

echo "▶ Local CLI install smoke..."
bash scripts/install-cli.sh --local >/dev/null
export PATH="$HOME/.local/bin:$PATH"
beanalis --version >/dev/null && ok "beanalis --version" || bad "beanalis not on PATH"

if beanalis doctor --no-probe 2>&1 | grep -q "All checks passed\|api_key"; then
  ok "beanalis doctor"
else
  bad "beanalis doctor failed"
fi

echo ""
if [[ $fail -eq 0 ]]; then
  echo "✅ Ready for public release."
  echo "   Tag: git tag v0.0.1 && git tag cli-v0.0.1 && git push origin --tags"
  echo "   See docs/PUBLISHING.md"
else
  echo "❌ Fix failures above before publishing."
  exit 1
fi
