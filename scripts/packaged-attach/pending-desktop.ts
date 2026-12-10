import type { ChildProcess } from 'node:child_process';
import { fail } from './run-dir.mts';

function waitForClose(closed: Promise<void>, ms: number) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); });
  return Promise.race([closed.then(() => true), timeout]).finally(() => clearTimeout(timer));
}

export class PendingDesktop {
  private stopping = false;
  private pending?: { child: ChildProcess; closed: Promise<void> };

  async attach<T>(launch: () => ChildProcess, connect: (child: ChildProcess) => Promise<T>) {
    if (this.stopping) fail('cleanup', 'Driver has stopped accepting Desktop attachments');
    if (this.pending) fail('cleanup', 'Previous Desktop attachment still owns a child');
    const child = launch();
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    this.pending = { child, closed };
    try {
      const attached = await Promise.race([connect(child), closed.then(() => fail('assertion', 'A1 Desktop exited during attachment'))]);
      this.pending = undefined;
      return attached;
    } catch (error) {
      await this.reap();
      throw error;
    }
  }

  async stop() {
    this.stopping = true;
    await this.reap();
  }

  async reap() {
    const pending = this.pending;
    if (!pending) return;
    const { child, closed } = pending;
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    if (!await waitForClose(closed, 2000)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (!await waitForClose(closed, 3000)) fail('cleanup', `Failed to reap spawned Desktop PID ${child.pid}`);
    }
    this.pending = undefined;
  }
}
