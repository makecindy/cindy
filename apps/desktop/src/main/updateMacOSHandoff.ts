import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMacOSUpdateScript, type MacUpdateScriptParams } from './updateScriptMacOS';

type MacUpdateRequest = Omit<MacUpdateScriptParams, 'extractDir' | 'scriptPath'>;

export class MacUpdateHandoffError extends Error {
  constructor(readonly stage: string, cause: unknown) {
    super('updater_spawn_failed', { cause });
  }
}

function launchctl(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/launchctl', args, { stdio: 'ignore', timeout: 5_000, killSignal: 'SIGKILL' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('mac_update_launchctl_failed'));
    });
  });
}

function jobPlist(label: string, scriptPath: string): string {
  const script = scriptPath.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>${script}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
</dict></plist>`;
}

function jobScript(target: string, pid: number, update: string): string {
  return [
    '#!/bin/bash',
    'DIR="${0%/*}"',
    'cleanup() {',
    '    rm -f "$DIR"/{job.plist,update.sh,starting,ready,commit}',
    '    rmdir "$DIR" 2>/dev/null',
    `    /bin/launchctl bootout "${target}"`,
    '}',
    'trap cleanup EXIT',
    '[ "$PPID" = 1 ] || exit 1',
    'echo "$$" > "$DIR/starting" && mv "$DIR/starting" "$DIR/ready" || exit 1',
    'while [ -f "$DIR/ready" ]; do',
    '    if [ "$SECONDS" -ge 15 ]; then',
    '        mv "$DIR/ready" "$DIR/starting" 2>/dev/null && exit 1',
    '        break',
    '    fi',
    `    kill -0 ${pid} 2>/dev/null || break`,
    '    sleep 0.05',
    'done',
    '[ -f "$DIR/commit" ] || exit 1',
    update,
  ].join('\n');
}

export async function handoffMacOSUpdate(request: MacUpdateRequest): Promise<void> {
  const domain = `gui/${os.userInfo().uid}`;
  const label = `app.cindy.update.${randomUUID()}`;
  const target = `${domain}/${label}`;
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cindy-update-'));
  const scriptPath = path.join(dir, 'update.sh');
  const plistPath = path.join(dir, 'job.plist');
  const ready = path.join(dir, 'ready');
  let stage = 'prepare';
  try {
    const update = buildMacOSUpdateScript({ ...request, scriptPath, extractDir: path.join(dir, 'extract') });
    fs.writeFileSync(scriptPath, jobScript(target, request.pid, update), { mode: 0o600 });
    fs.writeFileSync(plistPath, jobPlist(label, scriptPath), { mode: 0o600 });
    stage = 'bootstrap';
    await launchctl(['bootstrap', domain, plistPath]);
    stage = 'ready_timeout';
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(ready)) {
        stage = 'verify_process';
        const pid = Number(fs.readFileSync(ready, 'utf8'));
        if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('mac_update_invalid_pid');
        process.kill(pid, 0);
        stage = 'commit';
        fs.renameSync(ready, path.join(dir, 'commit'));
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('mac_update_not_ready');
  } catch (cause) {
    if (stage !== 'prepare') await launchctl(['bootout', target]).catch(() => {});
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
    throw new MacUpdateHandoffError(stage, cause);
  }
}
