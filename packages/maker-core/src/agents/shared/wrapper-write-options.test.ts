import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { classifyShellCommand, reviewAction } from './auto-review.js';

const roots = ['/repo'];
const classify = (command: string, platform: NodeJS.Platform = 'linux') =>
  classifyShellCommand(command, roots, { platform });

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('包装命令自带的写文件参数', () => {
  it.each([
    'time -o out.txt ls',
    'time -oout.txt ls',
    'time -a -o out.txt ls',
    'time -ao out.txt ls',
    'time -ao 5 ls',
    'time -aoout.txt ls',
    'time -vo cat ls',
    'time -f %e -o out.txt ls',
    'time -f%e -oout.txt ls',
    'time --output out.txt ls',
    'time --output=out.txt ls',
    'time --out=out.txt ls',
    'time --o out.txt ls',
    'time -o "out file.txt" ls',
    '/usr/bin/time -o out.txt ls',
    'busybox time -o out.txt ls',
    'ls && time -o out.txt ls',
  ])('time 的输出文件与重定向一样送审:%s', (command) => {
    expect(classify('ls > out.txt')).toBe('prompt');
    expect(classify(command)).toBe('prompt');
  });

  it.each([
    'script out.txt ls',
    'script -q out.txt ls -la',
    'script -aq out.txt ls',
    'script -q -t 0 out.txt ls',
    'script -t /dev/null cat ls',
    'script -F /dev/null other ls',
    'script -c ls out.txt',
    'script out.txt -c ls',
    'script -c ls',
    'script -q --command=ls',
    'script -c ls 2> /dev/null',
    'script -c ls 2>/dev/null',
    'script -- ls',
    'script out.txt -- ls',
    'script -O out.txt -c ls',
    'script -qOout.txt -c ls',
    'script -c ls -B out.txt',
    'script -c ls -I in.txt',
    'script --log-out=out.txt -c ls',
    'script --log-o out.txt -c ls',
    'script -c ls --log-io out.txt',
    'script -T timing.txt -c ls /dev/null',
    'script -qTtiming.txt -c ls /dev/null',
    'script -c ls /dev/null -T timing.txt',
    'script -ttiming.txt -c ls /dev/null',
    'script --timing=timing.txt -c ls /dev/null',
    'script --ti=timing.txt -c ls /dev/null',
  ])('script 的输出文件与重定向一样送审:%s', (command) => {
    expect(classify(command)).toBe('prompt');
    expect(classify(command, 'darwin')).toBe('prompt');
  });

  it.each([
    'watch -s shots ls',
    'watch -sshots ls',
    'watch -n1 -tsshots ls',
    'watch --shotsdir=shots ls',
    'watch --shots shots ls',
    'unshare --net=ns/net ls',
    'unshare --setuid 0 --mount=ns/mnt ls',
  ])('其余包装命令的写入路径同样送审:%s', (command) => {
    expect(classify(command)).toBe('prompt');
  });

  it.each([
    'timeout 5 time -o out.txt ls',
    'nice -n 5 script -q out.txt ls',
    'watch -n 1 time -o out.txt ls',
    "script -c 'time -o out.txt ls' /dev/null",
    'env FOO=1 time -o out.txt ls',
  ])('多层包装时逐层检查:%s', (command) => {
    expect(classify(command)).toBe('prompt');
  });

  it.each([
    'time -Z ls',
    'time --ver ls',
    'time -$X ls',
    'time --output= ls',
    'script --log=out.txt -c ls /dev/null',
    'script -Z /dev/null ls',
    'watch --unknown ls',
  ])('无法识别的参数送审:%s', (command) => {
    expect(classify(command)).toBe('prompt');
  });

  it.each([
    'time -o /etc/out.txt ls',
    'time -ao/etc/out.txt ls',
    'time --out=/etc/out.txt ls',
    'time -o .env ls',
    'env -C /etc time -o out.txt ls',
    'time -o /etc/out.txt env -C /repo ls',
    'script /etc/out.txt ls',
    'script -q /etc/out.txt',
    'script -c ls /etc/out.txt',
    'script -T /etc/out.txt -c ls /dev/null',
    'env -C /etc script -c ls',
    'watch -s /etc ls',
    'unshare --mount=/etc/out.txt ls',
    'nohup time -o /etc/out.txt ls',
  ])('受保护位置沿用重定向的审批级别:%s', (command) => {
    expect(classify('ls > /etc/out.txt')).toBe('prompt-each-time');
    expect(classify(command)).toBe('prompt-each-time');
  });

  it('工作目录未知时相对输出路径逐次确认', () => {
    const opts = { platform: 'linux' as const, cwdUnknown: true };
    expect(classifyShellCommand('ls > out.txt', roots, opts)).toBe('prompt-each-time');
    expect(classifyShellCommand('time -o out.txt ls', roots, opts)).toBe('prompt-each-time');
    expect(classifyShellCommand('script -c ls', roots, opts)).toBe('prompt-each-time');
    expect(classifyShellCommand('time ls', roots, opts)).toBe('auto-approve');
  });

  it.runIf(process.platform !== 'win32')('经符号链接离开工作目录的输出路径逐次确认', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'wrapper-write-')));
    temporaryDirectories.push(base);
    const workspace = join(base, 'workspace');
    const outside = join(base, 'outside');
    mkdirSync(workspace);
    mkdirSync(outside);
    symlinkSync(outside, join(workspace, 'link'));
    const review = (command: string) => reviewAction({ kind: 'exec', command, cwd: workspace }, [workspace]);
    expect(review('ls > link/out.txt')).toBe('prompt-each-time');
    expect(review('time -o link/out.txt ls')).toBe('prompt-each-time');
    expect(review('script -q link/out.txt ls')).toBe('prompt-each-time');
    expect(review('time -o out.txt ls')).toBe('prompt');
    expect(review('time ls')).toBe('auto-approve');
  });

  it('合并短选项后的内层命令仍按原规则判断', () => {
    expect(classify('time -ao out.txt rm -rf /outside')).toBe('prompt-each-time');
    expect(classify('time --out out.txt rm -rf /outside')).toBe('prompt-each-time');
  });

  it.each([
    'time ls',
    'time -p ls -la',
    'time -l ls',
    'time -h ls',
    'time -v ls',
    'time -- ls',
    'time -f %e ls',
    'time -fo ls',
    'time --format=%e ls',
    'time --verb ls',
    '/usr/bin/time -lp git status',
    'time grep -o pattern src/a.ts',
    'time ls -o',
    'time -o /dev/null ls',
    'time rg --files 2>/dev/null',
    'script -q /dev/null ls -la',
    'script -aq /dev/null git status',
    'script /dev/null grep -T pattern src/a.ts',
    'script -q -c ls /dev/null',
    'script -q -e -c "git status" /dev/null',
    'script -q -c ls /dev/null 2>/dev/null',
    'script -q -c ls /dev/null 2> /dev/null',
    'script -q -E never -c ls /dev/null',
    'script -t -c ls /dev/null',
    'script -O /dev/null -c ls',
    'watch ls',
    'watch -n 1 ls',
    'watch -n1 -d ls',
    'watch --differences=permanent git status',
    'watch ls -s src',
    'unshare -r ls',
    'unshare --net --fork ls',
    'nohup ls',
    'timeout 5 ls',
    'nice -n 5 ls',
    'stdbuf -o L ls',
    'prlimit -o RESOURCE ls',
    'flock /tmp/lock ls',
    'caffeinate -i ls',
  ])('普通只读用法仍直接放行:%s', (command) => {
    expect(classify(command)).toBe('auto-approve');
    expect(classify(command, 'darwin')).toBe('auto-approve');
  });
});
