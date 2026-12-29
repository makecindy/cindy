import * as fs from 'node:fs/promises';
import type { RemoteHost } from '../RemoteHost.js';
import { buildUploadScript } from './cc-manager-installer.js';

export interface FileServiceProbeResult {
  nodeReady: boolean;
  installed: boolean;
  schemaVersion: number | null;
  bundleVersion: string | null;
  binaryPath: string;
  nodeBinaryPath: string;
  rgPath: string | null;
}

export async function probeFileService(host: RemoteHost): Promise<FileServiceProbeResult> {
  const script = String.raw`#!/usr/bin/env bash
set -u
SERVER_VER="${'$'}{1:-v1}"
INSTALL_DIR="$HOME/.xdt-server/$SERVER_VER"
NODE_BIN="$INSTALL_DIR/node/bin/node"
FS_DIR="$INSTALL_DIR/file-service"
FS_BIN="$FS_DIR/file-service.mjs"

mkdir -p "$INSTALL_DIR" "$FS_DIR" && chmod 700 "$INSTALL_DIR" "$FS_DIR"
printf 'NODE_BIN %s\n' "$NODE_BIN"
printf 'FS_BIN %s\n' "$FS_BIN"

if [ -x "$NODE_BIN" ]; then
  V="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || true)"
  if [ -n "$V" ]; then printf 'NODE_READY %s\n' "$V"; fi
else
  printf 'NODE_MISSING\n'
fi

if [ -f "$FS_BIN" ]; then
  V="$("$NODE_BIN" "$FS_BIN" --version 2>/dev/null || true)"
  if [ -n "$V" ]; then printf 'FS_READY %s\n' "$V"; fi
else
  printf 'FS_MISSING\n'
fi

# ripgrep 探测:PATH 里的 rg 优先;fallback 到 claude-code standalone 自带的
# vendor rg(如果这台机器装过 claude agent)。找不到就不输出 RG_PATH,搜索/
# 文件名索引在该 host 上降级(daemon 不带 --rg 启动)。
RG_BIN="$(command -v rg 2>/dev/null || true)"
if [ -z "$RG_BIN" ]; then
  RG_BIN="$(ls "$INSTALL_DIR"/claude-code/*/node_modules/@anthropic-ai/claude-code/vendor/ripgrep/*/rg 2>/dev/null | head -1 || true)"
fi
if [ -n "$RG_BIN" ] && [ -x "$RG_BIN" ]; then printf 'RG_PATH %s\n' "$RG_BIN"; fi
exit 0
`;
  const result = await host.exec(`bash -l -s -- v1`, {
    input: script,
    timeoutMs: 15_000,
    label: 'file-service-probe',
  });
  return parseFileServiceProbeOutput(result.stdout);
}

export async function installFileServiceBundle(
  host: RemoteHost,
  opts: { bundlePath: string },
): Promise<{ ready: boolean; error?: string; probe: FileServiceProbeResult }> {
  const probe1 = await probeFileService(host);
  if (!probe1.nodeReady) {
    return {
      ready: false,
      error:
        'bundled node not installed on remote — run installRemoteAgent first to bootstrap node',
      probe: probe1,
    };
  }

  const bytes = await fs.readFile(opts.bundlePath);
  if (bytes.length === 0) {
    return {
      ready: false,
      error: 'upload failed: local bundle is empty (0 bytes)',
      probe: probe1,
    };
  }
  const script = buildUploadScript(probe1.binaryPath, bytes.length);
  const result = await host.exec(`bash -c ${shellQuoteSh(script)}`, {
    input: bytes,
    timeoutMs: 60_000,
    label: 'file-service-upload',
  });
  if (result.exitCode !== 0) {
    return {
      ready: false,
      error: `upload failed: remote bash exit=${result.exitCode}: ${result.stderr.trim().slice(0, 200) || '(no stderr)'}`,
      probe: probe1,
    };
  }

  const probe2 = await probeFileService(host);
  if (!probe2.installed) {
    return {
      ready: false,
      error: `file-service uploaded (${bytes.length} bytes) but --version probe failed (node: ${probe2.nodeBinaryPath})`,
      probe: probe2,
    };
  }
  return { ready: true, probe: probe2 };
}

export async function uninstallFileService(host: RemoteHost): Promise<void> {
  await host.exec(`bash -c 'rm -rf "$HOME/.xdt-server/v1/file-service"'`, {
    timeoutMs: 10_000,
    label: 'file-service-uninstall',
  });
}

function shellQuoteSh(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function parseFileServiceProbeOutput(stdout: string): FileServiceProbeResult {
  const lines = stdout.split(/\r?\n/);
  const get = (prefix: string): string | null => {
    for (const line of lines) {
      if (line.startsWith(prefix + ' ')) return line.slice(prefix.length + 1).trim();
      if (line === prefix) return '';
    }
    return null;
  };

  const binaryPath = get('FS_BIN') ?? '$HOME/.xdt-server/v1/file-service/file-service.mjs';
  const nodeBinaryPath = get('NODE_BIN') ?? '$HOME/.xdt-server/v1/node/bin/node';
  const nodeReady = get('NODE_READY') !== null;
  const rgRaw = get('RG_PATH');
  const rgPath = rgRaw && rgRaw.length > 0 ? rgRaw : null;

  const readyRaw = get('FS_READY');
  let installed = false;
  let schemaVersion: number | null = null;
  let bundleVersion: string | null = null;
  if (readyRaw) {
    try {
      const j = JSON.parse(readyRaw) as { bundleVersion?: string; schemaVersion?: number };
      bundleVersion = j.bundleVersion ?? null;
      schemaVersion = typeof j.schemaVersion === 'number' ? j.schemaVersion : null;
      installed = schemaVersion !== null;
    } catch {
      installed = false;
    }
  }

  return { nodeReady, installed, schemaVersion, bundleVersion, binaryPath, nodeBinaryPath, rgPath };
}
