import { expect, it, vi } from 'vitest';
import { documentFileBodyRefFor, documentFileBodyScope, registerDocumentFileBodyRef } from '../lib/activeFileBodyHandle';

function draft() {
  return { current: { isDirty: () => true, save: vi.fn(async () => true) } };
}

it('separates local, SSH, linked-device and alternate workdir document handles', () => {
  const scopes = [
    documentFileBodyScope('same-session', '/workdir', null, null),
    documentFileBodyScope('same-session', '/workdir', 'ssh-host', null),
    documentFileBodyScope('same-session', '/workdir', null, 'linked-device'),
    documentFileBodyScope('same-session', '/other-workdir', null, null),
  ];
  const handles = scopes.map(() => draft());
  const unregister = scopes.map((scope, index) => registerDocumentFileBodyRef(scope, handles[index]!));
  try {
    expect(scopes.map(scope => documentFileBodyRefFor(scope).current)).toEqual(handles.map(ref => ref.current));
    expect(documentFileBodyRefFor(documentFileBodyScope('different-session', '/workdir', null, null)).current).toBeNull();
  } finally {
    unregister.forEach(remove => remove());
  }
});

it('does not clear the new document handle when an earlier route releases the same scope', () => {
  const scope = documentFileBodyScope('replacement-session', '/workdir', null, null);
  const read = documentFileBodyRefFor(scope);
  const older = draft();
  const newer = draft();
  const releaseOld = registerDocumentFileBodyRef(scope, older);
  const releaseNew = registerDocumentFileBodyRef(scope, newer);
  try {
    releaseOld();
    expect(read.current).toBe(newer.current);
  } finally {
    releaseNew();
  }
  expect(read.current).toBeNull();
});
