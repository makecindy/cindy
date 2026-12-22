#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const option = (name) => { const index = process.argv.indexOf(name); return index > 0 ? process.argv[index + 1] : undefined; };
const userCargo = path.join(homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
const cargo = process.env.CARGO || (existsSync(userCargo) ? userCargo : 'cargo');
const rustc = process.env.RUSTC || path.join(path.dirname(cargo), process.platform === 'win32' ? 'rustc.exe' : 'rustc');
const host = /^host: (.+)$/m.exec(spawnSync(existsSync(rustc) ? rustc : 'rustc', ['-vV'], { encoding: 'utf8' }).stdout ?? '')?.[1];
const target = option('--target') ?? host;
if (!target) throw new Error('AGENT_NET_NODE_REQUIRES_RUST: no Rust toolchain found');
const out = path.resolve(option('--out') ?? path.join(root, '..', '..', '..', 'apps', 'desktop', 'resources', 'agent-net', 'cindy-agent-net.node'));
const built = target.includes('windows') ? 'cindy_agent_net_node.dll' : target.includes('apple') ? 'libcindy_agent_net_node.dylib' : 'libcindy_agent_net_node.so';

const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(root, 'target');
const result = spawnSync(cargo, ['build', '--release', '--locked', '--target', target, '--manifest-path', path.join(root, 'Cargo.toml'),
  '--target-dir', targetDir], { stdio: 'inherit', windowsHide: true });
if (result.error || result.status !== 0) throw new Error(`AGENT_NET_NODE_BUILD_FAILED: cargo ${result.error?.message ?? 'exited ' + result.status}`);
mkdirSync(path.dirname(out), { recursive: true });
const partial = `${out}.${process.pid}.tmp`;
try {
  copyFileSync(path.join(targetDir, target, 'release', built), partial);
  renameSync(partial, out);
} catch (error) {
  rmSync(partial, { force: true });
  throw error;
}
console.log(`[agent-net-native] ${target} -> ${out}`);
