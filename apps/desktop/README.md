# Cindy Desktop

Electron + React + TypeScript desktop client for Cindy.

## Development

```bash
# From project root
pnpm dev:desktop
```

During development, Forge uses Vite 8 (the `vite-main-dev` alias) and Rolldown for the main process to reduce memory use. File watching stays enabled. Preloads, workers, renderer servers and release builds keep the existing Vite toolchain.

Local, remote and inspect launches use a 4096 MiB Node old-space limit for Forge by default. Electron and its child processes keep their previous environment. An explicit limit in `NODE_OPTIONS` takes precedence. For example, to raise the limit for a single debugging session, run `NODE_OPTIONS=--max-old-space-size=8192 pnpm dev:desktop:remote --region=global` in a POSIX shell.

After changing dependencies, run `pnpm install --frozen-lockfile`. To check both the watched development entry and the release entry, run `pnpm --filter desktop exec vitest run scripts/ci/forge-ci-vite.test.mjs`. The test also edits a dependency and verifies recovery after a syntax error.

## Build

```bash
pnpm build
```
