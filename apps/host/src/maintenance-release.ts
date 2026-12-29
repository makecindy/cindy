import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';

function send(child: ChildProcess, message: string) {
  return new Promise<void>((resolve, reject) => {
    child.send(message, error => error ? reject(error) : resolve());
  });
}

export async function confirmMaintenanceGate(child: ChildProcess, observerId: string, timeoutMs: number) {
  const [reply] = await Promise.all([
    once(child, 'message', { signal: AbortSignal.timeout(timeoutMs) }),
    send(child, 'prepare'),
  ]);
  if (reply[0] !== observerId) throw new Error('Unverified maintenance release gate');
  return () => send(child, observerId);
}

export function waitForMaintenanceRelease(observerId: string) {
  return new Promise<void>(resolve => {
    const abandon = () => process.exit(1);
    if (!process.connected || !process.send) return abandon();
    process.once('disconnect', abandon);
    process.once('message', prepare => {
      if (prepare !== 'prepare') return abandon();
      process.once('message', permit => {
        if (permit !== observerId) return abandon();
        process.off('disconnect', abandon);
        process.disconnect!();
        resolve();
      });
      process.send!(observerId, error => { if (error) abandon(); });
    });
  });
}
