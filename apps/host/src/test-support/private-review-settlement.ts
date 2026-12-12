import { once } from 'node:events';
import { mock } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import type { ReviewStartTransaction } from '../../../desktop/src/main/localDb/worker/opHandlers/reviewStartReceiptTx.js';

export function settlementProbe(scenario: string, sqlite: Database.Database, operationId: string) {
  let raced = false;
  let retries = 0;
  let held = false;
  let foreignTransactions = 0;
  function raceRevision() {
    sqlite.prepare('UPDATE review_start_receipts SET revision=revision+1 WHERE operation_id=?').run(operationId);
    raced = true;
  }
  return {
    get held() { return held; },
    reserve() {
      if (scenario !== 'reserved-hold') return;
      mock.timers.enable({ apis: ['setTimeout'] });
      held = true;
    },
    readResult() {
      mock.timers.enable({ apis: ['setTimeout'] });
      held = scenario === 'active-hold';
    },
    beforeReceipt(command: ReviewStartTransaction) {
      if (raced) return;
      if (command.action === 'abandonReservation' && scenario === 'reserved-hold') raceRevision();
      if (command.action === 'transition' && scenario === 'race-' + command.command.step) raceRevision();
    },
    foreignTransaction(): never {
      foreignTransactions++;
      throw new Error('Unexpected replacement database transaction');
    },
    warn() { retries++; },
    async observe() {
      try {
        for (;;) {
          await flush();
          const message = once(process, 'message');
          process.send!({ retries, foreignTransactions });
          const [command] = await message;
          if (command === 'done') return;
          if (command === 'unhold') held = false;
          mock.timers.tick(5000);
        }
      } finally {
        mock.timers.reset();
      }
    },
  };
}
