import { expect, it, vi } from 'vitest';
import { createCompanionCloudCommandCore } from '../commandCore.js';

it('rejects sparse merge source IDs before calling the runtime', async () => {
  const mergeCindy = vi.fn(async () => ({ ok: true as const, merged: 1, messages: 0, memories: 0, skills: 0, renamed: [] }));
  const command = createCompanionCloudCommandCore(vi.fn(), () => ({ mergeCindy, setCloudSync: vi.fn() }));

  await expect(command.mergeCindy('keep', new Array(1))).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  expect(mergeCindy).not.toHaveBeenCalled();
});
