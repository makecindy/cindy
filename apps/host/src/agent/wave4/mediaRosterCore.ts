import type { DocumentRegistration } from '../../assembly/request-document.js';

type Entry = Pick<DocumentRegistration, 'owner' | 'document' | 'signal'>;
const readers = new WeakMap<object, () => { revision: number; entries: Entry[] }>();

export function createMediaRoster() {
  let revision = 0;
  const active = new Set<Entry>();
  const read = () => ({ revision, entries: [...active] });
  return (registration: Entry) => {
    active.add(registration);
    revision++;
    readers.set(registration.signal, read);
    registration.signal.addEventListener('abort', () => {
      active.delete(registration);
      readers.delete(registration.signal);
      revision++;
    }, { once: true });
  };
}

export function readMediaRoster(identity: object) {
  const read = readers.get(identity);
  if (!read) throw new Error('[PRECONDITION_FAILED] Media roster unavailable');
  return read;
}
