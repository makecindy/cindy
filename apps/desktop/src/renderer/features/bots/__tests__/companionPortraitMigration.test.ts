import { describe, expect, it, vi } from 'vitest';
import { migrateLegacyCompanionPortrait, type CompanionPortraitMigrationDeps } from '../animated-avatar/companionPortraitMigration';

const MANAGED = `cindy-media://blobs/${'0f3c2a9b'.repeat(8)}.png`;

function deps(match: Awaited<ReturnType<CompanionPortraitMigrationDeps['identify']>>) {
  return {
    identify: vi.fn(async () => match),
    render: vi.fn(async (index: number) => `data:image/png;base64,portrait-${index}`),
    save: vi.fn(async () => undefined),
  };
}

describe('migrateLegacyCompanionPortrait', () => {
  it('re-saves a recognised legacy portrait with the animated artwork', async () => {
    const mocks = deps({ index: 3, source: 'gallery-17', distance: 2, margin: 20 });
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, mocks)).resolves.toBe(true);
    expect(mocks.render).toHaveBeenCalledWith(3);
    expect(mocks.save).toHaveBeenCalledWith('bot-1', 'portrait-3');
  });

  it('leaves animated artwork, unknown images, emoji and presets untouched', async () => {
    const animated = deps({ index: 3, source: 'animated', distance: 1, margin: 20 });
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, animated)).resolves.toBe(false);
    const unknown = deps(null);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: MANAGED }, unknown)).resolves.toBe(false);
    const emoji = deps({ index: 3, source: 'gallery-26', distance: 1, margin: 20 });
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: '🐱' }, emoji)).resolves.toBe(false);
    await expect(migrateLegacyCompanionPortrait({ id: 'bot-1', avatar: 'cindy://avatar/preset/cindy' }, emoji)).resolves.toBe(false);
    for (const mocks of [animated, unknown, emoji]) expect(mocks.save).not.toHaveBeenCalled();
    expect(emoji.identify).not.toHaveBeenCalled();
  });
});
