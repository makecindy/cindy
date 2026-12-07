import { expect, it, vi } from 'vitest';

vi.mock('@/themes/local-themes', () => ({ getLocalThemes: () => [], onLocalThemesChange: () => () => undefined }));
import { getThemeFamilies } from '@/themes/families';
import { BUILTIN_THEME_FAMILIES } from '../../../../shared/themeFamilies';

it('lists the same built-in theme families, in order and by name, as the app', () => {
  expect(getThemeFamilies().map(({ id, name }) => ({ id, name }))).toEqual(
    BUILTIN_THEME_FAMILIES.map(({ id, name }) => ({ id, name })),
  );
});
