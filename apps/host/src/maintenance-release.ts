import type { ChildProcess } from 'node:child_process';

function send(child: ChildProcess, message: string) {
  return new Promise<void>((resolve, reject) => {
    try {
      child.send(message, error => error ? reject(error) : resolve());
    } catch (error) {
      reject(error);
    }
  });
}

function gateClosedError(kind: 'exit' | 'disconnect', code: number | null, signal: NodeJS.Signals | null) {
  if (kind === 'disconnect') {
    return new Error('Host disconnected before confirming maintenance release gate');
  }
  const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
  return new Error(`Host exited (${detail}) before confirming maintenance release gate`);
}

export async function confirmMaintenanceGate(child: ChildProcess, observerId: string, timeoutMs: number) {
  if (child.exitCode !== null || child.signalCode !== null) {
    throw gateClosedError('exit', child.exitCode, child.signalCode);
  }
  if (!child.connected) {
    throw gateClosedError('disconnect', null, null);
  }
  const reply = await new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('close', onExit);
      child.off('disconnect', onDisconnect);
      child.off('error', onError);
      action();
    };
    const onMessage = (message: unknown) => finish(() => resolve(message));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(() => reject(gateClosedError('exit', code, signal)));
    const onDisconnect = () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        finish(() => reject(gateClosedError('exit', child.exitCode, child.signalCode)));
        return;
      }
      finish(() => reject(gateClosedError('disconnect', null, null)));
    };
    const onError = (error: Error) => finish(() => reject(error));
    const timer = setTimeout(() => {
      const error = new Error(
        `Timed out after ${timeoutMs}ms waiting for maintenance release gate (host pid=${child.pid ?? 'unknown'} still active)`,
      );
      Object.assign(error, { code: 'ABORT_ERR', name: 'AbortError' });
      finish(() => reject(error));
    }, timeoutMs);

    child.on('message', onMessage);
    child.on('exit', onExit);
    child.on('close', onExit);
    child.on('disconnect', onDisconnect);
    child.on('error', onError);

    void send(child, 'prepare').catch(error => finish(() => reject(error)));
  });
  if (reply !== observerId) throw new Error('Unverified maintenance release gate');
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
