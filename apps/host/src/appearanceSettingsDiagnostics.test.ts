import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  flushMainLogSync,
  getCurrentMainLogPath,
  initLogger,
} from '../../desktop/src/main/logger.js';
import * as appearanceCore from './appearanceSettingsCore.js';
import {
  resetAppearanceSettingsFields,
  writeAppearanceSettingsPatch,
} from './profile-settings.mjs';

const SUITE_LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-appearance-diag-logs-'));
initLogger({
  logDir: SUITE_LOG_DIR,
  isPackaged: true,
  level: 'warn',
  version: 'appearance-diag-fixture',
});
flushMainLogSync({ enterSyncMode: true });

test.after(() => {
  fs.rmSync(SUITE_LOG_DIR, { recursive: true, force: true });
});

let clockNow = 1_750_000_000_000;

function readNewDiagnosticLines(startOffset: number): string[] {
  const logPath = getCurrentMainLogPath();
  if (!logPath || !fs.existsSync(logPath)) return [];
  const delta = fs.readFileSync(logPath, 'utf8').slice(startOffset);
  return delta
    .split('\n')
    .filter((line) => line.includes('[appearance-settings]') && line.includes('Failed to read appearance settings'));
}

function currentLogOffset(): number {
  const logPath = getCurrentMainLogPath();
  if (!logPath || !fs.existsSync(logPath)) return 0;
  return fs.readFileSync(logPath, 'utf8').length;
}

function parseDiagnosticPayload(line: string): { op: string; stage: string; code: string } {
  const marker = 'Failed to read appearance settings ';
  const idx = line.indexOf(marker);
  assert.ok(idx >= 0, `Missing diagnostic marker in line: ${line}`);
  return JSON.parse(line.slice(idx + marker.length)) as { op: string; stage: string; code: string };
}

function createProfileFixture(t: test.TestContext, ownerId: string | null = null, content = JSON.stringify({ uiSize: 18 })) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-appearance-diag-profile-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'appearance-settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return { input: { dataDir, ownerId }, file, initialContent: content };
}

function assertInternalReadError(error: unknown): boolean {
  assert.ok(error instanceof Error);
  assert.equal((error as NodeJS.ErrnoException).code, 'INTERNAL');
  assert.equal(error.message, '[INTERNAL] Unable to read appearance settings');
  return true;
}

test('handles hostile error objects with throwing getters across lstat, openSync, fstatSync, and readSync', async (t) => {
  const hooks = ['lstat', 'open', 'fstat', 'read'] as const;

  for (const hook of hooks) {
    clockNow += 120_000;
    const nowMock = t.mock.method(Date, 'now', () => clockNow);
    const { input, file, initialContent } = createProfileFixture(t);
    const startOffset = currentLogOffset();

    let codeReads = 0;
    let syscallReads = 0;
    const hostileError = {};
    Object.defineProperty(hostileError, 'code', {
      enumerable: true,
      get() {
        codeReads += 1;
        throw new Error('hostile-code-getter-secret-account@example.com');
      },
    });
    Object.defineProperty(hostileError, 'syscall', {
      enumerable: true,
      get() {
        syscallReads += 1;
        throw new Error('hostile-syscall-getter-secret-account@example.com');
      },
    });

    let active = true;
    if (hook === 'lstat') {
      const orig = fs.lstatSync;
      t.mock.method(fs, 'lstatSync', function (target: fs.PathLike, ...rest: unknown[]) {
        if (active && String(target) === file) throw hostileError;
        return Reflect.apply(orig, fs, [target, ...rest]);
      });
    } else if (hook === 'open') {
      const orig = fs.openSync;
      t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
        if (active && String(target) === file) throw hostileError;
        return Reflect.apply(orig, fs, [target, ...rest]);
      });
    } else if (hook === 'fstat') {
      const origOpen = fs.openSync;
      const origFstat = fs.fstatSync;
      let targetFd = -1;
      t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
        const fd = Reflect.apply(origOpen, fs, [target, ...rest]) as number;
        if (active && String(target) === file) targetFd = fd;
        return fd;
      });
      t.mock.method(fs, 'fstatSync', function (fd: number, ...rest: unknown[]) {
        if (active && fd === targetFd) throw hostileError;
        return Reflect.apply(origFstat, fs, [fd, ...rest]);
      });
    } else {
      const origOpen = fs.openSync;
      const origRead = fs.readSync;
      let targetFd = -1;
      t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
        const fd = Reflect.apply(origOpen, fs, [target, ...rest]) as number;
        if (active && String(target) === file) targetFd = fd;
        return fd;
      });
      t.mock.method(fs, 'readSync', function (fd: number, ...rest: unknown[]) {
        if (active && fd === targetFd) throw hostileError;
        return Reflect.apply(origRead, fs, [fd, ...rest]);
      });
    }

    try {
      await assert.rejects(
        () => writeAppearanceSettingsPatch(input, { motion: 0 }),
        assertInternalReadError,
      );
    } finally {
      active = false;
      nowMock.mock.restore();
      t.mock.restoreAll();
    }

    assert.equal(fs.readFileSync(file, 'utf8'), initialContent);
    assert.ok(codeReads <= 1, `${hook}: error.code must be read at most once, got ${codeReads}`);
    assert.ok(syscallReads <= 1, `${hook}: error.syscall must be read at most once, got ${syscallReads}`);

    const lines = readNewDiagnosticLines(startOffset);
    assert.equal(lines.length, 1, `${hook}: expected 1 diagnostic log line`);
    const line = lines[0];
    assert.deepEqual(parseDiagnosticPayload(line), {
      op: 'readStrictAppearanceOverrides',
      stage: hook === 'lstat' ? 'lstat' : 'unknown',
      code: 'UNKNOWN',
    });
    assert.equal(line.includes('hostile-code-getter'), false);
    assert.equal(line.includes('hostile-syscall-getter'), false);
    assert.equal(line.includes('secret-account@example.com'), false);
    assert.equal(line.includes(file), false);
  }
});

test('logs only controlled fields for realistic OS errors and never leaks paths, accounts, or untrusted code strings', async (t) => {
  const cases = [
    {
      name: 'open EACCES with account and path in message',
      hook: 'open' as const,
      error: Object.assign(
        new Error('EACCES: permission denied, open /Users/alice.secret@example.com/appearance-settings.json'),
        { code: 'EACCES', syscall: 'open', path: '/Users/alice.secret@example.com/appearance-settings.json' },
      ),
      expectedStage: 'open',
      expectedCode: 'EACCES',
    },
    {
      name: 'fstat EIO with syscall',
      hook: 'fstat' as const,
      error: Object.assign(
        new Error('EIO: i/o error on /var/profiles/alice.secret@example.com/appearance-settings.json'),
        { code: 'EIO', syscall: 'fstat', path: '/var/profiles/alice.secret@example.com/appearance-settings.json' },
      ),
      expectedStage: 'fstat',
      expectedCode: 'EIO',
    },
    {
      name: 'read EIO with syscall',
      hook: 'read' as const,
      error: Object.assign(
        new Error('EIO: read failed for bob.secret@example.com'),
        { code: 'EIO', syscall: 'read', path: '/var/data/bob.secret@example.com/appearance-settings.json' },
      ),
      expectedStage: 'read',
      expectedCode: 'EIO',
    },
    {
      name: 'lstat EPERM with syscall',
      hook: 'lstat' as const,
      error: Object.assign(
        new Error('EPERM: operation not permitted, lstat /var/profiles/carol.secret@example.com/appearance-settings.json'),
        { code: 'EPERM', syscall: 'lstat', path: '/var/profiles/carol.secret@example.com/appearance-settings.json' },
      ),
      expectedStage: 'lstat',
      expectedCode: 'EPERM',
    },
    {
      name: 'account-like string in error.code and error.syscall',
      hook: 'open' as const,
      error: Object.assign(
        new Error('sensitive failure'),
        { code: 'alice.secret@example.com', syscall: 'bob.secret@example.com' },
      ),
      expectedStage: 'unknown',
      expectedCode: 'UNKNOWN',
    },
    {
      name: 'oversized and non-string error.code',
      hook: 'open' as const,
      error: Object.assign(
        new Error('oversized'),
        { code: 'E'.repeat(1024), syscall: 42 },
      ),
      expectedStage: 'unknown',
      expectedCode: 'UNKNOWN',
    },
  ];

  for (const item of cases) {
    clockNow += 120_000;
    const nowMock = t.mock.method(Date, 'now', () => clockNow);
    const { input, file, initialContent } = createProfileFixture(t);
    const startOffset = currentLogOffset();

    let active = true;
    if (item.hook === 'lstat') {
      const orig = fs.lstatSync;
      t.mock.method(fs, 'lstatSync', function (target: fs.PathLike, ...rest: unknown[]) {
        if (active && String(target) === file) throw item.error;
        return Reflect.apply(orig, fs, [target, ...rest]);
      });
    } else if (item.hook === 'open') {
      const orig = fs.openSync;
      t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
        if (active && String(target) === file) throw item.error;
        return Reflect.apply(orig, fs, [target, ...rest]);
      });
    } else if (item.hook === 'fstat') {
      const origOpen = fs.openSync;
      const origFstat = fs.fstatSync;
      let targetFd = -1;
      t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
        const fd = Reflect.apply(origOpen, fs, [target, ...rest]) as number;
        if (active && String(target) === file) targetFd = fd;
        return fd;
      });
      t.mock.method(fs, 'fstatSync', function (fd: number, ...rest: unknown[]) {
        if (active && fd === targetFd) throw item.error;
        return Reflect.apply(origFstat, fs, [fd, ...rest]);
      });
    } else {
      const origOpen = fs.openSync;
      const origRead = fs.readSync;
      let targetFd = -1;
      t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
        const fd = Reflect.apply(origOpen, fs, [target, ...rest]) as number;
        if (active && String(target) === file) targetFd = fd;
        return fd;
      });
      t.mock.method(fs, 'readSync', function (fd: number, ...rest: unknown[]) {
        if (active && fd === targetFd) throw item.error;
        return Reflect.apply(origRead, fs, [fd, ...rest]);
      });
    }

    try {
      await assert.rejects(
        () => writeAppearanceSettingsPatch(input, { motion: 0 }),
        assertInternalReadError,
      );
    } finally {
      active = false;
      nowMock.mock.restore();
      t.mock.restoreAll();
    }

    assert.equal(fs.readFileSync(file, 'utf8'), initialContent);
    const lines = readNewDiagnosticLines(startOffset);
    assert.equal(lines.length, 1, `${item.name}: expected 1 log line`);
    const line = lines[0];
    assert.deepEqual(parseDiagnosticPayload(line), {
      op: 'readStrictAppearanceOverrides',
      stage: item.expectedStage,
      code: item.expectedCode,
    });
    assert.equal(line.includes('alice.secret@example.com'), false);
    assert.equal(line.includes('bob.secret@example.com'), false);
    assert.equal(line.includes('carol.secret@example.com'), false);
    assert.equal(line.includes('appearance-settings.json'), false);
    assert.equal(line.includes('permission denied'), false);
    assert.equal(line.includes(file), false);
    assert.equal(line.includes('EEEEEEEE'), false);
  }
});

test('records stage unknown rather than read when readBoundedFileNoFollowSync throws EIO without syscall on truncation', async (t) => {
  clockNow += 120_000;
  const nowMock = t.mock.method(Date, 'now', () => clockNow);
  const { input, file, initialContent } = createProfileFixture(t);
  const startOffset = currentLogOffset();

  const origOpen = fs.openSync;
  const origRead = fs.readSync;
  let targetFd = -1;
  const openMock = t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
    const fd = Reflect.apply(origOpen, fs, [target, ...rest]) as number;
    if (String(target) === file) targetFd = fd;
    return fd;
  });
  const readMock = t.mock.method(fs, 'readSync', function (fd: number, ...rest: unknown[]) {
    if (fd === targetFd) return 0;
    return Reflect.apply(origRead, fs, [fd, ...rest]);
  });

  try {
    await assert.rejects(
      () => writeAppearanceSettingsPatch(input, { motion: 0 }),
      assertInternalReadError,
    );
  } finally {
    openMock.mock.restore();
    readMock.mock.restore();
    nowMock.mock.restore();
  }

  assert.equal(fs.readFileSync(file, 'utf8'), initialContent);
  const lines = readNewDiagnosticLines(startOffset);
  assert.equal(lines.length, 1);
  assert.deepEqual(parseDiagnosticPayload(lines[0]), {
    op: 'readStrictAppearanceOverrides',
    stage: 'unknown',
    code: 'EIO',
  });
  assert.equal(lines[0].includes('"stage":"read"'), false);
});

test('keeps INTERNAL when openSync throws ENOENT after lstat succeeds while missing file on lstat stays normal', async (t) => {
  clockNow += 120_000;
  const nowMock = t.mock.method(Date, 'now', () => clockNow);
  const { input: missingInput, file: missingFile } = createProfileFixture(t);
  fs.rmSync(missingFile);
  const offsetMissing = currentLogOffset();

  const saved = await writeAppearanceSettingsPatch(missingInput, { motion: 0 });
  assert.equal(saved.motion, 0);
  assert.equal(readNewDiagnosticLines(offsetMissing).length, 0);

  const { input, file, initialContent } = createProfileFixture(t);
  const offsetRace = currentLogOffset();
  const origOpen = fs.openSync;
  const openMock = t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
    if (String(target) === file) {
      throw Object.assign(new Error('ENOENT: no such file or directory, open'), {
        code: 'ENOENT',
        syscall: 'open',
      });
    }
    return Reflect.apply(origOpen, fs, [target, ...rest]);
  });

  try {
    await assert.rejects(
      () => writeAppearanceSettingsPatch(input, { motion: 0 }),
      assertInternalReadError,
    );
  } finally {
    openMock.mock.restore();
    nowMock.mock.restore();
  }

  assert.equal(fs.readFileSync(file, 'utf8'), initialContent);
  const lines = readNewDiagnosticLines(offsetRace);
  assert.equal(lines.length, 1);
  assert.deepEqual(parseDiagnosticPayload(lines[0]), {
    op: 'readStrictAppearanceOverrides',
    stage: 'open',
    code: 'ENOENT',
  });
});

test('throttles by op and stage across different accounts and alternating codes, then logs again after window expires', async (t) => {
  clockNow += 120_000;
  const nowMock = t.mock.method(Date, 'now', () => clockNow);
  const acctA = createProfileFixture(t, 'owner-alpha');
  const acctB = createProfileFixture(t, 'owner-beta');
  const startOffset = currentLogOffset();

  const origOpen = fs.openSync;
  const origRead = fs.readSync;
  let openMode: 'eacces' | 'eio' | 'pass' = 'eacces';
  let targetReadFd = -1;

  const openMock = t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
    const p = String(target);
    if (p === acctA.file || p === acctB.file) {
      if (openMode === 'eacces') {
        throw Object.assign(new Error('open denied'), { code: 'EACCES', syscall: 'open' });
      }
      if (openMode === 'eio') {
        throw Object.assign(new Error('open io'), { code: 'EIO', syscall: 'open' });
      }
      const fd = Reflect.apply(origOpen, fs, [target, ...rest]) as number;
      targetReadFd = fd;
      return fd;
    }
    return Reflect.apply(origOpen, fs, [target, ...rest]);
  });
  const readMock = t.mock.method(fs, 'readSync', function (fd: number, ...rest: unknown[]) {
    if (fd === targetReadFd) {
      throw Object.assign(new Error('read io'), { code: 'EIO', syscall: 'read' });
    }
    return Reflect.apply(origRead, fs, [fd, ...rest]);
  });

  try {
    await assert.rejects(() => writeAppearanceSettingsPatch(acctA.input, { motion: 0 }), assertInternalReadError);
    openMode = 'eio';
    clockNow += 10_000;
    await assert.rejects(() => writeAppearanceSettingsPatch(acctB.input, { motion: 0 }), assertInternalReadError);

    openMode = 'pass';
    await assert.rejects(() => writeAppearanceSettingsPatch(acctB.input, { motion: 0 }), assertInternalReadError);

    const beforeExpiry = readNewDiagnosticLines(startOffset);
    assert.equal(beforeExpiry.length, 2);
    assert.deepEqual(parseDiagnosticPayload(beforeExpiry[0]), {
      op: 'readStrictAppearanceOverrides',
      stage: 'open',
      code: 'EACCES',
    });
    assert.deepEqual(parseDiagnosticPayload(beforeExpiry[1]), {
      op: 'readStrictAppearanceOverrides',
      stage: 'read',
      code: 'EIO',
    });

    openMode = 'eio';
    clockNow += 60_001;
    await assert.rejects(() => writeAppearanceSettingsPatch(acctB.input, { motion: 0 }), assertInternalReadError);

    const afterExpiry = readNewDiagnosticLines(startOffset);
    assert.equal(afterExpiry.length, 3);
    assert.deepEqual(parseDiagnosticPayload(afterExpiry[2]), {
      op: 'readStrictAppearanceOverrides',
      stage: 'open',
      code: 'EIO',
    });
  } finally {
    openMock.mock.restore();
    readMock.mock.restore();
    nowMock.mock.restore();
  }
});

test('isolates logger and throttle failures so external INTERNAL result and file content are unchanged', async (t) => {
  clockNow += 120_000;
  const nowMock = t.mock.method(Date, 'now', () => clockNow);
  const { input, file, initialContent } = createProfileFixture(t);

  const origOpen = fs.openSync;
  const openMock = t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
    if (String(target) === file) {
      throw Object.assign(new Error('open io error'), { code: 'EIO', syscall: 'open' });
    }
    return Reflect.apply(origOpen, fs, [target, ...rest]);
  });

  const diagObj = (appearanceCore as { appearanceReadDiagnostics?: { warn: (...args: unknown[]) => void } })
    .appearanceReadDiagnostics;
  assert.ok(diagObj, 'appearanceReadDiagnostics must be exported for diagnostic emission');
  const warnMock = t.mock.method(diagObj, 'warn', () => {
    throw new Error('logger-sink-exploded');
  });

  try {
    await assert.rejects(
      () => writeAppearanceSettingsPatch(input, { motion: 0 }),
      assertInternalReadError,
    );
    assert.equal(warnMock.mock.callCount(), 1);
  } finally {
    warnMock.mock.restore();
    nowMock.mock.restore();
  }

  let openThrew = false;
  openMock.mock.restore();
  const openMock2 = t.mock.method(fs, 'openSync', function (target: fs.PathLike, ...rest: unknown[]) {
    if (String(target) === file) {
      openThrew = true;
      throw Object.assign(new Error('open io error 2'), { code: 'EIO', syscall: 'open' });
    }
    return Reflect.apply(origOpen, fs, [target, ...rest]);
  });
  const origDateNow = Date.now;
  let clockThrowCount = 0;
  const brokenClock = t.mock.method(Date, 'now', () => {
    if (openThrew) {
      openThrew = false;
      clockThrowCount += 1;
      throw new Error('throttle-clock-exploded');
    }
    return origDateNow();
  });

  try {
    await assert.rejects(
      () => writeAppearanceSettingsPatch(input, { motion: 0 }),
      assertInternalReadError,
    );
    assert.equal(clockThrowCount, 1);
  } finally {
    brokenClock.mock.restore();
    openMock2.mock.restore();
  }

  assert.equal(fs.readFileSync(file, 'utf8'), initialContent);
});

test('keeps corrupt JSON rejection unchanged without emitting OS-read diagnostic warnings', async (t) => {
  clockNow += 120_000;
  const nowMock = t.mock.method(Date, 'now', () => clockNow);
  const { input, file, initialContent } = createProfileFixture(t, null, '{corrupt-json');
  const startOffset = currentLogOffset();

  try {
    await assert.rejects(
      () => writeAppearanceSettingsPatch(input, { motion: 0 }),
      assertInternalReadError,
    );
    await assert.rejects(
      () => resetAppearanceSettingsFields(input, ['motion']),
      assertInternalReadError,
    );
  } finally {
    nowMock.mock.restore();
  }

  assert.equal(fs.readFileSync(file, 'utf8'), initialContent);
  assert.equal(readNewDiagnosticLines(startOffset).length, 0);
});


test('rejects untrusted lstat errors without overwriting existing settings', async (t) => {
  const getterError = Object.defineProperty({}, 'code', { get() { throw new Error('getter failed'); } });
  const failures: Array<[string, unknown]> = [
    ['callable ENOENT', Object.assign(function () {}, { code: 'ENOENT' })],
    ['string', 'ENOENT'],
    ['null', null],
    ['throwing code getter', getterError],
    ['throwing property check', new Proxy({}, { has() { throw new Error('has failed'); } })],
    ['non-string code', { code: 42 }],
  ];
  for (const [name, failure] of failures) {
    await t.test(name, async (child) => {
      const { input, file, initialContent } = createProfileFixture(child);
      const originalLstat = fs.lstatSync;
      const mock = child.mock.method(fs, 'lstatSync', ((target: fs.PathLike, ...args: unknown[]) => {
        if (String(target) === file) throw failure;
        return Reflect.apply(originalLstat, fs, [target, ...args]);
      }) as typeof fs.lstatSync);
      try {
        await assert.rejects(writeAppearanceSettingsPatch(input, { motion: 0 }), assertInternalReadError);
      } finally {
        mock.mock.restore();
      }
      assert.deepEqual(fs.readFileSync(file), Buffer.from(initialContent));
    });
  }
});
