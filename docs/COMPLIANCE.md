# Compliance and distribution

BeanAlis ships as a **standalone CLI**. This document summarizes licensing boundaries for public distribution.

## Components

| Component | License | Notes |
|-----------|---------|-------|
| BeanAlis source (this repo) | MIT | CLI + shared packages |
| User AI backend | User-provided | BeanAlis calls your configured OpenAI-compatible endpoint |

BeanAlis **does not** proxy requests through any third-party agent service. API traffic goes directly to endpoints you configure (`BEANALIS_API_BASE`).

## CLI distribution

- Release tarballs built with `scripts/build-cli-release.sh`
- Install script: `scripts/install-cli.sh`
- Requires Node.js 20+ on the target machine

## Trademarks

"BeanAlis" is the product name for this project. Third-party product names belong to their respective owners. This project is not affiliated with or endorsed by those vendors.

## Privacy

Configure your own API keys. Session data is stored locally under `~/.beanalis/` unless you enable optional telemetry (`BEANALIS_OTEL=1`).
