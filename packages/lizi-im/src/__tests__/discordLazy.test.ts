import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';

const loadDiscord = vi.hoisted(() => vi.fn());
vi.mock('discord.js', async importOriginal => {
  loadDiscord();
  return importOriginal();
});

it('keeps discord.js unloaded when importing the IM entry without connecting Discord', async () => {
  const require = createRequire(import.meta.url);
  const { DiscordOperationError, discordOperationFailure } = await import('@cindy/im');
  expect(discordOperationFailure(new DiscordOperationError('offline'))).toEqual({ ok: false, errorCode: 'offline' });
  expect(loadDiscord).not.toHaveBeenCalled();
  expect(require.cache[require.resolve('discord.js')]).toBeUndefined();
});
