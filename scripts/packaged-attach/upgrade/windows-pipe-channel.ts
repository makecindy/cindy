import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import type { Server } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Duplex, Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { MeasureChannel } from './guest-measure-core.ts';

const script = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const shell = ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File'];
export function pipeArguments(run: string, first: boolean) {
  assert.match(run, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  return [...shell, script('windows-pipe.ps1'), run, String(0x40000003 | (first ? 0x80000 : 0)), '8', 'D:P(A;;FA;;;{0})'];
}

export function relayHttp(server: Server, readable: Readable, writable: Writable) {
  server.maxRequestsPerSocket = 1;
  const socket = Duplex.fromWeb({ readable:Readable.toWeb(readable), writable:Writable.toWeb(writable) });
  server.emit('connection', socket);
  return socket;
}

export function windowsPipeChannel(dir: string, run: string) {
  const receipt = { status:'blocked', daclInstances:0, otherUserDenied:false, smbDenied:false, accountRemoved:false };
  const channel: MeasureChannel = { dir, async open(server) {
    pipeArguments(run, true);
    if (process.platform !== 'win32' || !process.env.CINDY_UPGRADE_ISOLATED_SID) throw Error('blocked: Windows pipe unavailable');
    const exe = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const children = new Set<ChildProcessWithoutNullStreams>(), exits = new Set<Promise<unknown>>();
    let closed = false;
    const terminate = () => { closed = true; for (const child of children) child.kill(); };
    const fail = () => { receipt.status = 'blocked'; terminate(); };
    const listen = (first: boolean): Promise<void> => new Promise((resolve,reject) => {
      if (closed || children.size >= 32) { reject(Error('blocked: pipe capacity')); return; }
      const child = spawn(exe, pipeArguments(run, first), { cwd:dir, windowsHide:true });
      const deadline = setTimeout(() => child.kill(), 15000);
      const exit = once(child,'close').catch(() => {});
      children.add(child); exits.add(exit);
      let verified = false, accepted = false;
      void exit.then(() => {
        exits.delete(exit); children.delete(child); clearTimeout(deadline);
        if (!verified) reject(Error('blocked: Windows pipe failed'));
        if (!accepted && !closed) fail();
      });
      createInterface({ input:child.stderr }).on('line', async line => {
        if (line === 'verified' && !verified) {
          clearTimeout(deadline); verified = true; receipt.daclInstances++; resolve();
        } else if (line === 'accepted' && verified && !accepted) {
          accepted = true;
          try {
            await listen(false);
            if (receipt.status !== 'ready') { child.kill(); return; }
            child.stdin.write(Buffer.from([1]));
            const socket = relayHttp(server, child.stdout, child.stdin);
            const timer = setTimeout(() => socket.destroy(), 65000);
            socket.once('close', () => { clearTimeout(timer); child.kill(); });
          } catch { fail(); }
        } else { fail(); reject(Error('blocked: unexpected pipe response')); }
      });
    });
    try {
      await listen(true); await listen(false);
      const audit = await promisify(execFile)(exe,[...shell,script('windows-pipe-audit.ps1'),run],{ cwd:dir, windowsHide:true, maxBuffer:8192 })
        .catch((error: {stdout?:string}) => ({stdout:error.stdout ?? '', failed:true}));
      const rows = audit.stdout.trim().split(/\r?\n/);
      receipt.otherUserDenied = rows.includes('local-denied'); receipt.smbDenied = rows.includes('smb-denied');
      receipt.accountRemoved = rows.includes('account-removed');
      assert.ok(!('failed' in audit) && !closed && receipt.daclInstances >= 2 && receipt.otherUserDenied && receipt.smbDenied && receipt.accountRemoved);
      receipt.status = 'ready';
    } catch (error) { terminate(); await Promise.all(exits); throw Error('blocked: private pipe security unproven',{cause:error}); }
    server.close = callback => {
      terminate(); void Promise.all(exits).then(() => callback?.()); return server;
    };
  } };
  return { channel, security:() => ({ ...receipt }) };
}
