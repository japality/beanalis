#!/usr/bin/env bash
# BeanAlis local CI — lint + build
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "╔══════════════════════════════════════════════════════════╗"
echo "║   BeanAlis CI — lint + build                            ║"
echo "╚══════════════════════════════════════════════════════════╝"

echo "▶ lint"
pnpm run lint

echo "▶ build"
pnpm run build

echo ""
echo "✅ CI passed (lint + build)"
