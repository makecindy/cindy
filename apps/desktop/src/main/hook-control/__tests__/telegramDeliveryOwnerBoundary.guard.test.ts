/**
 * Guard: account deletion purges the owner's Telegram delivery journals.
 *
 * `.sent` journals keep the actual Telegram text and entities. `resetHookControlOwnerBoundary` in
 * ipc.ts lives behind Electron startup and cannot run in a unit test, so this cross-file wiring is
 * checked statically; the purge itself is covered through `purgeTelegramDeliveryJournals` in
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
});
