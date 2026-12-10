import type { BackgroundCommandService } from './background-commands.js';

type ManagedService = Pick<BackgroundCommandService, 'dispose' | 'flushTerminationReports' | 'ownedCount' | 'whenReleased'>;

interface Logger {
  info?(message: string, data?: unknown): void;
  warn?(message: string, data?: unknown): void;
}

async function bounded(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(resolve, timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Keep retiring services alive until their execution scopes have really drained. */
export function createBackgroundCommandRetirement(logger: Logger, options = { flushMs: 2_000, drainMs: 10_000 }) {
  const retired = new Set<ManagedService>();

  function dispose(service: ManagedService): Promise<void> {
    return service.dispose().catch(() => {
      logger.warn?.('[background-command] service disposal failed; ownership remains tracked');
    });
  }

  return {
    retire(service: ManagedService): void {
      if (retired.has(service)) return;
      retired.add(service);
      const running = service.ownedCount();
      if (running) logger.info?.('[background-command] service retired while commands are still running', { running });
      void dispose(service);
      void service.whenReleased().then(() => {
        retired.delete(service);
        if (running) logger.info?.('[background-command] retired service released all command ownership', { running });
      });
    },

    async shutdown(current?: ManagedService): Promise<void> {
      const services = new Set(retired);
      if (current) services.add(current);

      // Reports belong to the current account only. Retired services already stopped delivery.
      if (current) await bounded(current.flushTerminationReports().catch(() => {}), options.flushMs);

      await bounded(Promise.all([...services].map(async service => {
        await dispose(service);
        await service.whenReleased();
      })), options.drainMs);
      const running = [...services].reduce((count, service) => count + service.ownedCount(), 0);
      if (running) logger.warn?.('[background-command] host shutdown with unconfirmed command ownership release', { running });
    },
  };
}
