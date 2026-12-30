import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { normalizeAcpToolCallForAutoReview } from '../acp/auto-review.js';
import { reviewAction, type ReviewableAction } from './auto-review.js';
import { describeLinkedReads, getAutoReviewActionTextLength } from './auto-review-decision.js';
import { findLinkedReads } from './linked-reads.js';

const canLink = (() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cindy-linked-reads-probe-'));
  try {
    symlinkSync('target.txt', path.join(dir, 'link.txt'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe('findLinkedReads — SSH 等无法在本机解析的任务', () => {
  const find = (action: ReviewableAction, blockedPath?: string) => findLinkedReads(action, {
    cwd: '/srv/app', workspaceRoots: ['/srv/app', '/srv/ref'], platform: 'linux', resolution: 'unavailable', blockedPath,
  });

  it('按 Claude Code 给出的位置送审', () => {
    expect(find({ kind: 'read', path: '/srv/app/a.txt' }, '/data/private/a.txt'))
      .toEqual([{ path: '/srv/app/a.txt', resolvedPath: '/data/private/a.txt' }]);
    expect(find({ kind: 'read', path: '/srv/app/a.txt' }, '/srv/app/.env'))
      .toEqual([{ path: '/srv/app/a.txt', resolvedPath: '/srv/app/.env' }]);
    expect(find({ kind: 'exec', command: 'cat a.txt' }, '/data/private/a.txt'))
      .toEqual([{ resolvedPath: '/data/private/a.txt' }]);
  });

  it('没有给出位置，或位置仍在项目与上层依赖目录内时不变', () => {
    expect(find({ kind: 'read', path: '/srv/app/a.txt' })).toEqual([]);
    expect(find({ kind: 'read', path: '/srv/app/a.txt' }, '/srv/ref/a.txt')).toEqual([]);
    expect(find({ kind: 'read', path: '/srv/app/node_modules/x/i.js' }, '/srv/node_modules/.pnpm/x@1/node_modules/x/i.js')).toEqual([]);
    expect(find({ kind: 'exec', command: 'cat a.txt' })).toEqual([]);
    expect(find({ kind: 'file-write', path: '/srv/app/a.txt' }, '/data/a.txt')).toEqual([]);
  });
});

describe('describeLinkedReads', () => {
  const request = { kind: 'permission' as const, description: 'show file' };
  const reads = [{ path: 'a.txt', resolvedPath: '/data/a\nb.txt' }, { resolvedPath: '/data/c.txt' }];

  it('在说明里列出实际位置，换行符不拆行', () => {
    expect(describeLinkedReads(request, reads).description).toBe('show file\na.txt → /data/a\\nb.txt\n/data/c.txt');
    expect(describeLinkedReads(request, [])).toBe(request);
  });

  it('审核不可用时，实际位置仍随来源说明显示', () => {
    expect(describeLinkedReads({ ...request, description: 'unavailable', metadata: { autoReviewUnavailable: true } }, [reads[1]!]))
      .toEqual({
        kind: 'permission',
        description: '/data/c.txt\n\nunavailable',
        metadata: { autoReviewUnavailable: true, imSourceDescription: '/data/c.txt' },
      });
  });

  it('实际位置计入送审长度', () => {
    expect(getAutoReviewActionTextLength({ kind: 'read', path: 'ab', linkedReads: [{ path: 'ab', resolvedPath: 'abc' }] })).toBe(7);
    expect(getAutoReviewActionTextLength({ kind: 'exec', command: 'ab', linkedReads: [{ resolvedPath: 'abc' }] })).toBe(5);
  });
});

describe.skipIf(!canLink)('findLinkedReads — 本机解析', () => {
  let home: string;
  let work: string;
  let outside: string;
  let credential: string;
  const write = (...parts: string[]) => {
    const file = path.join(...parts);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'fixture\n');
    return file;
  };
  const link = (target: string, ...parts: string[]) => {
    const file = path.join(...parts);
    mkdirSync(path.dirname(file), { recursive: true });
    symlinkSync(target, file);
  };

  beforeEach(() => {
    home = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'cindy-linked-reads-'));
    work = path.join(home, 'repo/app');
    credential = write(home, 'keys/service.pem');
    outside = write(home, 'documents/diary.txt');
    write(work, 'readme.txt');
    write(work, 'src/a.txt');
    write(work, '.env');
    write(home, 'repo/node_modules/.pnpm/dep@1/node_modules/dep/index.js');
    write(work, 'node_modules/.pnpm/in@1/node_modules/in/index.js');
    link('../../keys/service.pem', work, 'credential.txt');
    link('credential.txt', work, 'chain.txt');
    link('../../documents/diary.txt', work, 'memo.txt');
    link('../../documents/diary.txt', work, 'a b');
    link('../../documents/diary.txt', work, 'c d');
    if (process.platform !== 'win32') {
      link('../../documents/diary.txt', work, 'a\nb');
      link('../../documents/diary.txt', work, 'e\nf');
    }
    link('../../documents', work, 'docs');
    link('../../documents', work, 'my docs');
    link('../../missing/file.txt', work, 'dangling.txt');
    link('loop.txt', work, 'loop.txt');
    link('readme.txt', work, 'inside.txt');
    link('.env', work, 'settings.txt');
    link('../src', work, 'lib/src');
    link('../../../node_modules/.pnpm/dep@1/node_modules/dep', work, 'node_modules/@x/dep');
    link('.pnpm/in@1/node_modules/in', work, 'node_modules/in');
    link(work, home, 'repo-link');
    link(path.join(home, 'keys/service.pem'), home, 'documents/key-link.txt');
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const find = (action: ReviewableAction, options: { root?: string; blockedPath?: string } = {}) => findLinkedReads(action, {
    cwd: options.root ?? work, workspaceRoots: [options.root ?? work], platform: process.platform, resolution: 'host',
    blockedPath: options.blockedPath,
  });
  const read = (name: string, options?: { root?: string; blockedPath?: string }) =>
    find({ kind: 'read', path: name }, options).map((item) => item.resolvedPath);
  const command = (text: string, options?: { root?: string; blockedPath?: string }) =>
    find({ kind: 'exec', command: text }, options).map((item) => item.resolvedPath);

  it('读取链接时按实际位置判断', () => {
    expect(read('credential.txt')).toEqual([credential]);
    expect(read(path.join(work, 'chain.txt'))).toEqual([credential]);
    expect(read('memo.txt')).toEqual([outside]);
    expect(read('docs/diary.txt')).toEqual([outside]);
    expect(read('settings.txt')).toEqual([path.join(work, '.env')]);
    expect(read('dangling.txt')).toEqual([path.join(home, 'missing/file.txt')]);
    expect(read('memo.txt', { blockedPath: credential })).toEqual([credential]);
    expect(read(path.join(home, 'documents/key-link.txt'))).toEqual([credential]);
  });

  it('项目内文件、项目内链接、依赖链接和不存在的文件不受影响', () => {
    for (const name of ['readme.txt', 'inside.txt', 'lib/src/a.txt', 'node_modules/in/index.js',
      'node_modules/@x/dep/index.js', 'missing.txt', 'loop.txt', '.env']) {
      expect(read(name), name).toEqual([]);
      expect(command(`cat ${name}`), name).toEqual([]);
    }
  });

  it.skipIf(process.platform === 'win32')('保留解码后文件名中的真实换行', () => {
    expect(command("cat $'a\\nb'", { root: work })).toEqual([outside]);
    expect(command("cat $'a\\x20b'", { root: work })).toEqual([]);
    expect(command("cat $'c\\nd'", { root: work })).toEqual([]);
    expect(command("cat $'e\\nf'", { root: work })).toEqual([outside]);
  });

  it('项目目录本身经过链接时，两种写法都算项目内', () => {
    const linkedRoot = path.join(home, 'repo-link');
    expect(read('readme.txt', { root: linkedRoot })).toEqual([]);
    expect(read(path.join(work, 'readme.txt'), { root: linkedRoot })).toEqual([]);
    expect(read(path.join(linkedRoot, 'inside.txt'))).toEqual([]);
    expect(read('memo.txt', { root: linkedRoot })).toEqual([outside]);
  });

  describe.skipIf(process.platform === 'win32')('POSIX shell 命令', () => {
    it.each([
      'cat credential.txt', 'head -n 1 chain.txt', 'cat < credential.txt', 'cat readme.txt credential.txt',
      'cat {readme,credential}.txt', 'cat $PWD/credential.txt', 'cat ./cred\\ential.txt', "sed -n 1p 'credential.txt'",
      'cd src && cat ../credential.txt', 'grep fixture credential.txt | head -1',
    ])('读文件的命令同样按实际位置判断：%s', (text) => {
      expect(command(text)).toEqual([credential]);
    });

    it('命令里的链接目录、带空格的名字和通配符前缀', () => {
      expect(command('cat docs/diary.txt')).toEqual([outside]);
      expect(command('cat "my docs/diary.txt"')).toEqual([outside]);
      expect(command('cat my\\ docs/diary.txt')).toEqual([outside]);
      expect(command('cat docs/*')).toEqual([path.join(home, 'documents')]);
      expect(command('cd docs && cat diary.txt')).toEqual([outside]);
      expect(command('cat docs/../keys/service.pem')).toEqual([credential]);
      expect(command('cat memo.txt credential.txt')).toEqual([outside, credential]);
    });

    it('命令已写明的项目外位置沿用原有规则', () => {
      expect(command(`cat ${outside}`, { blockedPath: outside })).toEqual([]);
      expect(command('cat ../../documents/diary.txt', { blockedPath: outside })).toEqual([]);
      expect(command('cd src && cat ../readme.txt', { blockedPath: path.join(home, 'repo/readme.txt') })).toEqual([]);
      expect(command('cat node_modules/@x/dep/index.js', {
        blockedPath: path.join(home, 'repo/node_modules/.pnpm/dep@1/node_modules/dep/index.js'),
      })).toEqual([]);
    });

    it('命令没写明、只有 Claude Code 给出的位置也送审', () => {
      expect(command('cat a-link.txt', { blockedPath: outside })).toEqual([outside]);
      expect(command('ls keys', { blockedPath: credential })).toEqual([credential]);
    });

    it('项目目录本身经过链接时，命令里的绝对路径算项目内', () => {
      expect(command(`cat ${work}/readme.txt`, { root: path.join(home, 'repo-link') })).toEqual([]);
    });

    it('前一段命中解码后的凭据字样时，仍继续收集后续软链接读取', () => {
      const cmd = "find readme.txt -exec echo $'a\\n.env' \\; ; cat memo.txt";
      const linked = find({ kind: 'exec', command: cmd });
      expect(linked.map((item) => item.resolvedPath)).toEqual([outside]);
      expect(reviewAction({ kind: 'exec', command: cmd, linkedReads: linked }, [work], {
        cwd: work,
        platform: process.platform,
      })).toBe('prompt-each-time');
      expect(command("find readme.txt -exec echo $'a\\n.env' \\; ; cat $'memo.txt'")).toEqual([outside]);
      expect(command(`find readme.txt -exec sh -c 'echo .env; cat ${work}/memo.txt' \\;`)).toEqual([outside]);
    });
  });

  it('简单的读取命令按实际位置判断', () => {
    expect(command('cat credential.txt')).toEqual([credential]);
    expect(command('cat docs/diary.txt')).toEqual([outside]);
  });

  it('大量互相嵌套的链接不会拖慢判断', () => {
    for (let index = 0; index < 40; index += 1) link(`n${index + 1}/n${index + 1}`, work, `n${index}`);
    expect(read('n0')).toEqual([]);
  });

  it('大量文件参数共用一次解析上限，超出后送审', () => {
    for (let index = 0; index < 40; index += 1) link(`r${index + 1}/r${index + 1}`, work, `r${index}`);
    const repeatedOperandCount = process.platform === 'win32' ? 100 : 1_000;
    expect(command(`cat ${Array(repeatedOperandCount).fill('r0').join(' ')} memo.txt`)).toEqual([outside]);
    const names = Array.from({ length: 100 }, (_, index) => `r0/${index}`).join(' ');
    expect(command(`cat ${names} memo.txt`)).toHaveLength(1);
    expect(command(`cat memo.txt ${names}`)).toHaveLength(2);
  }, 30_000);

  it('花括号展开过多时送审，不漏掉其他参数', () => {
    const wide = `{${Array.from({ length: 70 }, (_, index) => `a${index}`).join(',')},credential.txt}`;
    for (const operand of [wide, '{a,b}'.repeat(600), '{a,'.repeat(600)]) {
      expect(command(`cat ${operand}`)).toHaveLength(1);
      expect(command(`cat ${operand} memo.txt`)).toContain(outside);
    }
    expect(command(`jq '{a: ${'{b: .c},'.repeat(20)}}' readme.txt`)).toEqual([]);
  });

  it('超出静态审核长度的命令不再解析，仍会送审', () => {
    const long = `echo '${'$('.repeat(25_000)}'; cat memo.txt`;
    const started = performance.now();
    expect(command(long)).toEqual([]);
    expect(command(long, { blockedPath: outside })).toEqual([outside]);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(reviewAction({ kind: 'exec', command: long }, [work])).toBe('prompt');
  });

  it('有实际位置证据时逐次送审', () => {
    const linkedReads = [{ path: 'memo.txt', resolvedPath: outside }];
    expect(reviewAction({ kind: 'read', path: 'memo.txt' }, [work])).toBe('auto-approve');
    expect(reviewAction({ kind: 'read', path: 'memo.txt', linkedReads }, [work])).toBe('prompt-each-time');
    expect(reviewAction({ kind: 'exec', command: 'cat memo.txt' }, [work])).toBe('auto-approve');
    expect(reviewAction({ kind: 'exec', command: 'cat memo.txt', linkedReads }, [work])).toBe('prompt-each-time');
  });

  it('插件引擎读取链接时也把实际的凭据位置送审', async () => {
    const rawInput = { path: path.join(work, 'credential.txt') };
    await expect(normalizeAcpToolCallForAutoReview({
      toolCall: { toolCallId: 'read', kind: 'read', title: 'Read', rawInput }, mcpTarget: null, reviewInput: rawInput,
      cwd: work, workspaceRoots: [work], writableRoots: [work], deviceHosted: false,
    })).resolves.toMatchObject({ kind: 'read', path: credential });
  });
});
