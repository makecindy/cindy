import { describe, expect, it } from 'vitest';

import { isDangerousAttachmentName } from '../attachmentSafety';
import { isRemoteFileOpenBlocked } from '../remoteFileOpenSafety';

const REMOTE_ONLY_NAMES = [
  'a.terminal', 'a.tool', 'a.workflow', 'a.scpt', 'a.inetloc', 'a.fileloc', 'a.webloc', 'a.mobileconfig',
  'a.msc', 'a.chm', 'a.ws', 'a.wsc', 'a.vb', 'a.xll', 'a.diagcab', 'a.settingcontent-ms',
  'a.library-ms', 'a.search-ms', 'a.iso', 'a.vhd', 'a.vhdx',
];

describe('remote file open policy', () => {
  it.each(['setup.exe', 'build.js', 'build.py', 'start.command', ...REMOTE_ONLY_NAMES])(
    'does not open %s directly',
    (name) => {
      expect(isRemoteFileOpenBlocked(name)).toBe(true);
      expect(isRemoteFileOpenBlocked(`C:\\cache\\${name.toUpperCase()}`)).toBe(true);
      expect(isRemoteFileOpenBlocked(`/cache/${name}`)).toBe(true);
    },
  );

  it.each(['setup.exe.', 'setup.exe ', 'setup.exe. .', 'console.msc..', '.bat', 'dir/.cmd'])(
    'recognizes %j',
    (name) => {
      expect(isRemoteFileOpenBlocked(name)).toBe(true);
    },
  );

  it.each([
    'report.pdf', 'photo.png', 'notes.docx', 'table.xlsx', 'archive.zip', 'log.txt', 'data.bin',
    'source.ts', 'README', 'exe', 'setup.exe.pdf', 'tools.exe/readme.txt', '', '.',
  ])('keeps %j openable', (name) => {
    expect(isRemoteFileOpenBlocked(name)).toBe(false);
  });

  it.each(REMOTE_ONLY_NAMES)('leaves the attachment policy for %s unchanged', (name) => {
    expect(isDangerousAttachmentName(name)).toBe(false);
  });
});
