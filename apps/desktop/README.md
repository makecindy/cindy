# Cindy Desktop

Electron + React + TypeScript desktop client for Cindy.

## Development

```bash
# From project root
pnpm dev:desktop
```

For automation against a fixed revision, add `--build-once` to the local or remote development command.

```bash
pnpm dev:desktop:remote --region=global --build-once
```

This builds the main process, workers, and preloads once per launch. Restart the development command to pick up changes to those files. Renderer dev servers and hot updates stay active. The flag also works with `restart:desktop:local` and `restart:desktop:remote`. Omit it for normal source development. Packaging is unchanged.

## Build

```bash
pnpm build
```
