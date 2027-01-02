import type { Logger } from '../../interfaces/logger.js';
import { AppServerResponseError } from './app-server/client.js';

const UNANSWERED_AFTER_MS = 15_000;
const quietly = (run: () => void): void => { try { run(); } catch { } };

export class RemoteStopWatch {
  constructor(private readonly enabled: boolean, private readonly logger: () => Pick<Logger, 'info' | 'warn'>,
    private readonly readFacts: () => { turnGeneration: number; sharedConnection: boolean }) {}

  observe<T>(request: Promise<T>, manualCompact: boolean): Promise<T> {
    if (this.enabled) quietly(() => {
      const startedAt = performance.now();
      const { turnGeneration, sharedConnection } = this.readFacts();
      let settled = false;
      let reported = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const report = (outcome: string): void => quietly(() => {
        const newTurnStarted = this.readFacts().turnGeneration !== turnGeneration;
        this.logger()[outcome === 'pending' ? 'warn' : 'info']('SSH Codex stop request exceeded 15s',
          { waitedMs: Math.floor(performance.now() - startedAt), sharedConnection, newTurnStarted, manualCompact, outcome });
      });
      const reportWhenDue = (): number => {
        const remainingMs = UNANSWERED_AFTER_MS - (performance.now() - startedAt);
        if (remainingMs <= 0 && !reported) {
          reported = true;
          report('pending');
        }
        return remainingMs;
      };
      const wait = (): void => quietly(() => {
        const remainingMs = settled ? 0 : reportWhenDue();
        if (remainingMs > 0) timer = setTimeout(wait, Math.ceil(remainingMs));
        timer?.unref?.();
      });
      const settle = (outcome: string): void => {
        settled = true;
        quietly(reportWhenDue);
        if (reported) report(outcome);
        quietly(() => clearTimeout(timer));
      };
      void request.then(() => settle('acknowledged'), (error: unknown) => {
        let outcome = 'failed';
        quietly(() => {
          if (error instanceof AppServerResponseError) outcome = 'rejected';
          else if (/app-server closed/.test(String(error))) outcome = 'connection-closed';
        });
        settle(outcome);
      });
      wait();
    });
    return request;
  }
}
