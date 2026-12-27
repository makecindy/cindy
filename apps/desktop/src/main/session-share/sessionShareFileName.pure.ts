import { SHARE_FILE_EXT } from './xdtshareFormat.pure.js';

export function sessionShareFileName(title: string | null | undefined): string {
  const name = (title || 'session')
    // eslint-disable-next-line no-control-regex -- Windows filename characters.
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).trim() || 'session';
  return `${name}${SHARE_FILE_EXT}`;
}
