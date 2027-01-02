import { expect, it } from 'vitest';
import { importTarget, takeConfirmedAppAction, withConfirmedAppAction } from '../confirmed';

it('lets one confirmation skip one second prompt, only for what was confirmed and only while it runs', async () => {
  await withConfirmedAppAction('skills.delete', { id: 'notes' }, async () => {
    expect(takeConfirmedAppAction('local-app.revoke', 'notes')).toBe(false);
    expect(takeConfirmedAppAction('skills.delete', 'calendar')).toBe(false);
    expect(takeConfirmedAppAction('skills.delete')).toBe(false);
    expect(takeConfirmedAppAction('skills.delete', 'notes')).toBe(true);
    expect(takeConfirmedAppAction('skills.delete', 'notes')).toBe(false);
  });
  await expect(withConfirmedAppAction('skills.delete', { id: 'notes' }, async () => { throw new Error('stopped'); })).rejects.toThrow('stopped');
  expect(takeConfirmedAppAction('skills.delete', 'notes')).toBe(false);
  await withConfirmedAppAction('storage.clear-legacy-images', {}, async () => {
    expect(takeConfirmedAppAction('storage.clear-legacy-images')).toBe(true);
  });
});

it('sends a saved key only to an address that was confirmed for that import', async () => {
  const items = [{ importId: 'one', addresses: ['https://relay.example'] }, { importId: 'two', addresses: ['https://other.example/v1'] }];
  await withConfirmedAppAction('provider-import.add', { items }, async () => {
    const allowed = (importId: string, address: string) => takeConfirmedAppAction('provider-import.add', importTarget(importId, address));
    expect(allowed('one', 'https://other.example/v1')).toBe(false);
    expect(allowed('started-in-settings', 'https://relay.example')).toBe(false);
    expect(allowed('one', 'https://relay.example/')).toBe(true);
    expect(allowed('one', 'https://relay.example/')).toBe(false);
    expect(allowed('two', 'https://other.example/v1')).toBe(true);
  });
});
