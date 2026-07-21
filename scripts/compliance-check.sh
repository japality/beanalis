#!/usr/bin/env bash
# BeanAlis compliance preflight — run before releases.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

FAIL=0
WARN=0

red() { printf '\033[31m✗\033[0m %s\n' "$*"; FAIL=$((FAIL + 1)); }
green() { printf '\033[32m✓\033[0m %s\n' "$*"; }
yellow() { printf '\033[33m!\033[0m %s\n' "$*"; WARN=$((WARN + 1)); }

echo "BeanAlis compliance check"
echo "========================"
echo ""

# 1. No third-party agent API proxy in source
if rg -q 'api\.cursor|cursor\.sh/v1|cursorapi' apps packages 2>/dev/null; then
  red "Possible third-party agent API endpoint in source"
else
  green "No third-party agent API proxy endpoints in apps/packages"
fi

# 2. Secrets not tracked
for f in .env key.txt; do
  if git check-ignore -q "$f" 2>/dev/null; then
    green "$f is gitignored"
  else
    yellow "$f is NOT in .gitignore (verify before publish)"
  fi
done

if git ls-files --error-unmatch .env key.txt >/dev/null 2>&1; then
  red ".env or key.txt is tracked by git — remove immediately"
fi

# 3. MIT license at root
if rg -q 'MIT License' LICENSE 2>/dev/null; then
  green "Root LICENSE is MIT"
else
  red "Root LICENSE is not MIT"
fi

# 4. CLI license
if rg -q '"license":\s*"MIT"' apps/cli/package.json; then
  green "CLI package declares MIT"
else
  yellow "CLI license field unclear"
fi

echo ""
if [ "$FAIL" -gt 0 ]; then
  echo "Result: FAILED ($FAIL error(s), $WARN warning(s))"
  exit 1
fi
echo "Result: PASSED ($WARN warning(s))"
exit 0
