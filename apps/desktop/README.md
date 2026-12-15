# Cindy Desktop

Electron + React + TypeScript desktop client for Cindy.

## Development

```bash
# From project root
pnpm dev:desktop
```

During development, Forge uses Vite 8 (the `vite-main-dev` alias) and Rolldown for the main process to reduce memory use. File watching stays enabled. Preloads, workers, renderer servers and release builds keep the existing Vite toolchain.

## Build

```bash
pnpm build
```
