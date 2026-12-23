import { realpath } from 'node:fs/promises';
import { readBoundedFileFollowLinks } from '../utils/readBoundedFile.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAX_MEMBER_NOTES_BYTES, normalizeMemberNotes, type MemberNotes } from '../savedSettingsProjections.js';

export function createProviderShareMemberNotesStore(options: {
  filePath: () => string;
  scopeKey: () => string;
}) {
  const store = createOverrideSettingsFile<MemberNotes>({
    ...options,
    defaults: () => ({ notes: {} }),
    normalize: normalizeMemberNotes,
    log: createLogger('provider-share:member-notes'),
    label: 'provider-share-member-notes',
    maxBytes: MAX_MEMBER_NOTES_BYTES,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
  });
  return {
    read(): Record<string, string> {
      store.invalidateIfChanged();
      return store.read().notes;
    },
    onChanged: store.onChanged,
    async readStrict(): Promise<Record<string, string>> {
      const scope = options.scopeKey();
      const file = options.filePath();
      try {
        const bytes = await realpath(file)
          .then(resolved => readBoundedFileFollowLinks(resolved, MAX_MEMBER_NOTES_BYTES))
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return Buffer.from('{}');
            throw error;
          });
        if (options.scopeKey() !== scope || options.filePath() !== file || !bytes) {
          throw new Error('Member note source changed or is unavailable');
        }
        const raw: unknown = JSON.parse(bytes.toString('utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('Invalid member notes');
        }
        return normalizeMemberNotes(raw).notes;
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'Could not read provider share member notes');
      }
    },
    async set(memberId: string, note: string, assertCurrent: () => void): Promise<void> {
      assertCurrent();
      try {
        await store.updateAtomic(({ value }) => {
          assertCurrent();
          const notes: Record<string, string> = Object.assign(Object.create(null), value.notes);
          if (note) notes[memberId] = note;
          else delete notes[memberId];
          return { notes };
        });
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'Could not save provider share member note');
      }
      assertCurrent();
    },
  };
}

export const providerShareReceivedNotes = createProviderShareMemberNotesStore({
  filePath: () => ownerScopedUserDataPath('provider-share-received-notes.json'),
  scopeKey: activeOwnerScopeKey,
});

export const providerShareMemberNotes = createProviderShareMemberNotesStore({
  filePath: () => ownerScopedUserDataPath('provider-share-member-notes.json'),
  scopeKey: () => {
    captureProviderManagementScope();
    return activeOwnerScopeKey();
  },
});
