# CLI installation

Install once, then run `beanalis` from anywhere.

## Requirements

- **Node.js 20+**
- macOS, Linux, or WSL (Windows native: use WSL)

---

## One-line install (from GitHub Release)

```bash
curl -fsSL https://raw.githubusercontent.com/japality/beanalis/main/scripts/install-cli.sh | sh
```

Ensure `~/.local/bin` is on your `PATH`.

Pin a version:

```bash
BEANALIS_VERSION=cli-v0.0.1 curl -fsSL .../install-cli.sh | sh
```

---

## Install from source

```bash
git clone https://github.com/japality/beanalis.git
cd beanalis
./scripts/install-cli.sh --local
```

This builds a bundled CLI and installs to `~/.beanalis`, with symlinks:

- `~/.local/bin/beanalis`
- `~/.local/bin/ba` (short alias)

---

## Verify

```bash
beanalis doctor
beanalis agent "run ls and report"
```

Configure credentials:

```bash
cp .env.example .env
# or: echo 'BEANALIS_API_KEY=...' >> ~/.beanalis/.env
```

---

## npm (optional)

From `apps/cli` after building:

```bash
pnpm --filter beanalis run bundle
cd apps/cli && npm publish
```

Global install after publish:

```bash
npm install -g beanalis
```

---

## Self-hosted releases

Set `BEANALIS_INSTALL_BASE` to your CDN or GitHub Releases URL when running the install script. See `scripts/build-cli-release.sh` for tarball layout.
