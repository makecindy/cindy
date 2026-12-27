// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dismissIdleSkills, keepIdleSkills, readIdleReminder, remindableIdleSkills } from '../idleSkillReminder';

const DAY_MS = 86_400_000;
const now = Date.UTC(2026, 10, 1);
const idle = (name: string, lastUsedAt: number | null = null) => ({ id: name, absolutePath: `/sample/${name}`, lastUsedAt });
const shown = (skills: ReturnType<typeof idle>[], at: number, owner = 'owner-a') =>
  remindableIdleSkills(skills, readIdleReminder(owner), at).map(({ id }) => id);

beforeEach(() => localStorage.clear());

describe('idle Skill reminder choices', () => {
  it('stays hidden for 30 days after dismissal, then only mentions Skills that became idle later', () => {
    dismissIdleSkills('owner-a', ['/sample/photo-notes'], now);
    const skills = [idle('photo-notes'), idle('recipe-helper')];
    expect(shown(skills, now + DAY_MS)).toEqual([]);
    expect(shown(skills, now + 29 * DAY_MS)).toEqual([]);
    expect(shown(skills, now + 31 * DAY_MS)).toEqual(['recipe-helper']);
  });

  it('mentions a dismissed Skill again only after it was used and became idle once more', () => {
    dismissIdleSkills('owner-a', ['/sample/photo-notes'], now);
    expect(shown([idle('photo-notes', now - DAY_MS)], now + 90 * DAY_MS)).toEqual([]);
    expect(shown([idle('photo-notes', now + 40 * DAY_MS)], now + 90 * DAY_MS)).toEqual(['photo-notes']);
  });

  it('keeps one Skill out of the reminder without hiding the others', () => {
    keepIdleSkills('owner-a', ['/sample/photo-notes'], now);
    expect(shown([idle('photo-notes'), idle('recipe-helper')], now + 1)).toEqual(['recipe-helper']);
  });

  it('keeps choices separate for each account', () => {
    dismissIdleSkills('owner-a', ['/sample/photo-notes'], now);
    expect(shown([idle('photo-notes')], now + 1, 'owner-b')).toEqual(['photo-notes']);
  });

  it.each(['not json', 'null', '{"hiddenUntil":"soon","kept":{"/sample/photo-notes":"yes"}}'])(
    'ignores damaged stored choices: %s', (stored) => {
      localStorage.setItem('skillhub.idleReminder.v1:owner-a', stored);
      expect(readIdleReminder('owner-a')).toEqual({ hiddenUntil: 0, kept: {} });
    },
  );

  it('does not fail when the choice cannot be stored', () => {
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    expect(() => dismissIdleSkills('owner-a', ['/sample/photo-notes'], now)).not.toThrow();
    write.mockRestore();
  });
});
