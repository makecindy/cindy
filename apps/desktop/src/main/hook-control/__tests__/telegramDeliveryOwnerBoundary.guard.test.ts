/**
 * Guard: account deletion purges the owner's Telegram delivery journals.
 *
 * `.sent` journals keep the actual Telegram text and entities. `resetHookControlOwnerBoundary` in
 * ipc.ts lives behind Electron startup and cannot run in a unit test, so this cross-file wiring is
 * checked statically (including that the account-deletion boundary awaits the purge, so it does
 * not finish or quit while the removal is pending); the purge itself is covered through `purgeTelegramDeliveryJournals` in
 * telegramDelivery.test.ts. If this wiring is lost, deleting an account leaves sent message text on
 * disk (privacy), or the bridge writes journals outside the owner-scoped directory.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('official Telegram delivery owner boundary wiring', () => {
  it('purges the bridge directory on account deletion and keeps it owner-scoped', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'ipc.ts'), 'utf8');
    const reset = source.slice(source.indexOf('export function resetHookControlOwnerBoundary'));
    expect(reset).toContain('purgeTelegramDeliveryJournals(deliveryDirectory, options?.clearPersisted)');
    expect(source).toContain("telegramDeliveryDirectory = ownerScopedUserDataPath('telegram-delivery-receipts')");
  });

  it('awaits the purge before the account-deletion boundary moves on', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'ipc.ts'), 'utf8');
    const reset = source.slice(source.indexOf('export function resetHookControlOwnerBoundary'));
    expect(reset).toMatch(/^export function resetHookControlOwnerBoundary\([^)]*\): Promise<void> \{/);
    expect(reset.slice(0, reset.indexOf('\n}\n'))).toContain('return journalPurge;');
    const bootstrap = fs.readFileSync(path.join(__dirname, '..', '..', 'bootstrap-electron.ts'), 'utf8');
    expect(bootstrap).toContain("await resetHookControlOwnerBoundary({ clearPersisted: reason === 'account-deletion' });");
  });

  it('hands journal rows to callers only through the durable exit', () => {
    // Review family (PR #4263): a journal can be visible before its directory sync succeeded, so
    // any exit that returns a row without `durable()` could report an unsynced receipt as
    // persisted. New `return read(...)`-style exits or a raw `receipt: read` reopen that family.
    const source = fs.readFileSync(path.join(__dirname, '..', 'telegramDelivery.ts'), 'utf8')
      .replace(/function read\(key: string\)[^\n]*\n/, '');
    expect(source).not.toMatch(/return\s+(?:read|readReceipt)\(/);
    expect(source).not.toMatch(/return\s+(?:previous|concurrent|reconciled)\s*;/);
    expect(source).toContain('receipt: readDurable,');
  });
});
