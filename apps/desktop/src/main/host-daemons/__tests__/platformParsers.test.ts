/**
 * host-daemons 平台来源的解析层。
 *
 * 这层是唯一的「平台文本 → 条目」入口。macOS 本机没有环境，只用真实样例文本锁住
 * 解析；Linux 侧在 WSL2 Ubuntu 上做过真实的 systemd / crontab 建、跑、停、删验证。
 */

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  createCrontabAdapter,
  cronEntryId,
  defaultLaunch,
  parseCronLine,
  parseCrontab,
  removeCronLine,
  resolveCronCwd,
  resolveCronEnvironment,
  splitCronCommand,
} from '../crontab.js';
import type { CronExecution } from '../crontab.js';
import {
  createLaunchAgentsAdapter,
  parseLaunchAgentPlist,
  parseLaunchctlList,
  toHostDaemonTrigger,
} from '../launchAgents.js';
import {
  createSystemdUserAdapter,
  parseSystemdListUnits,
  parseSystemdUnitFile,
  stateOf,
  unitTextDependsOn,
} from '../systemdUser.js';
import { combineHostDaemonAdapters } from '../target.js';
import type { ExecResult, RawHostDaemon } from '../target.js';
import { toRawHostDaemon } from '../scheduledTasks.js';

describe('launchd', () => {
  it('按 plutil 真实输出取 Label、命令与触发', () => {
    const plist = parseLaunchAgentPlist(
      JSON.stringify({
        Label: 'com.cindy.backup',
        ProgramArguments: ['/usr/bin/env', 'node', '/tmp/backup.mjs'],
        StartInterval: 3600,
      }),
      'fallback.plist',
    );
    expect(plist).toEqual({
      label: 'com.cindy.backup',
      command: '/usr/bin/env node /tmp/backup.mjs',
      runAtLoad: false,
      timeTriggered: true,
    });
    expect(toHostDaemonTrigger(plist!)).toBe('schedule');
  });

  it('Program 是可执行文件、ProgramArguments 是它的参数；命令要完整；RunAtLoad 记为登录启动', () => {
    const plist = parseLaunchAgentPlist(
      JSON.stringify({ Program: '/usr/local/bin/tool', ProgramArguments: ['--flag', 'x'], RunAtLoad: true }),
      'fallback.plist',
    );
    expect(plist?.command).toBe('/usr/local/bin/tool --flag x');
    expect(toHostDaemonTrigger(plist!)).toBe('logon');
  });

  it('没有 Label 时退回文件名，坏 JSON 直接丢弃', () => {
    expect(parseLaunchAgentPlist('{"RunAtLoad":true}', 'com.a.plist')?.label).toBe('com.a.plist');
    expect(parseLaunchAgentPlist('not json', 'com.a.plist')).toBeNull();
  });

  it('launchctl list 用 `-` 表示未运行，并跳过表头', () => {
    const jobs = parseLaunchctlList('PID\tStatus\tLabel\n123\t0\tcom.cindy.a\n-\t0\tcom.cindy.b\n');
    expect(jobs.get('com.cindy.a')).toEqual({ running: true });
    expect(jobs.get('com.cindy.b')).toEqual({ running: false });
    expect(jobs.has('Label')).toBe(false);
  });
});

describe('systemd 用户单元', () => {
  it('剥掉 systemd 的 ExecStart 前缀并取时间表达式', () => {
    const file = parseSystemdUnitFile(
      [
        '[Unit]',
        'Description=Daily backup',
        '# comment',
        '',
        '[Service]',
        'ExecStart=-/usr/bin/node /tmp/backup.mjs',
        '[Timer]',
        'OnCalendar=*-*-* 04:00:00',
      ].join('\n'),
    );
    expect(file.execStart).toBe('/usr/bin/node /tmp/backup.mjs');
    expect(file.description).toBe('Daily backup');
    expect(file.schedule).toBe('OnCalendar=*-*-* 04:00:00');
  });

  it('list-units 跳过表头与无效行（真实 Ubuntu WSL 输出，带引号描述）', () => {
    // 取自 WSL2 Ubuntu 里 `systemctl --user list-units --type=service --type=timer
    // --all --plain --no-legend` 的原始输出：列是 NAME/LOAD/ACTIVE/SUB/DESCRIPTION，
    // 描述里的引号与空格会把「按空白切分」的实现带偏。
    const units = parseSystemdListUnits(
      [
        'cindy-probe.service              loaded active   running Cindy host-daemon probe',
        'gpg-agent.service                loaded inactive dead    GnuPG cryptographic agent and passphrase cache',
        'ubuntu-insights-collect.service  loaded inactive dead    "Collect platform report using Ubuntu Insights while respecting consent"',
        'cindy-probe.timer                loaded active   waiting Cindy host-daemon probe timer',
        'UNIT FILE STATE ACTIVE SUB DESCRIPTION',
        'junk-line',
      ].join('\n'),
    );
    expect(units.get('cindy-probe.service')).toEqual({ active: 'active', sub: 'running' });
    expect(units.get('cindy-probe.timer')).toEqual({ active: 'active', sub: 'waiting' });
    expect(units.get('gpg-agent.service')).toEqual({ active: 'inactive', sub: 'dead' });
    expect(units.size).toBe(4);
  });

  it('timer 条目跟随它 service 的运行状态，等待触发不算正在运行', () => {
    // WSL 实测：`systemctl --user start foo.service` 后 timer 仍是 waiting，
    // 只看 timer 自己的 active 会让「立即运行」后状态永远停在待执行。
    const runtime = new Map([
      ['cindy-probe.timer', { active: 'active', sub: 'waiting' }],
      ['cindy-probe.service', { active: 'active', sub: 'running' }],
    ]);
    expect(stateOf('cindy-probe.timer', runtime)).toBe('running');
    runtime.set('cindy-probe.service', { active: 'inactive', sub: 'dead' });
    expect(stateOf('cindy-probe.timer', runtime)).toBe('ready');
    expect(stateOf('cindy-probe.timer', new Map())).toBe('ready');
    // systemctl 读不到运行时状态时不能说它在跑，也不能说它没跑。
    expect(stateOf('cindy-probe.timer', null)).toBe('unknown');
  });

  it('单元文本是否依赖某个执行面：认 Unit= 与依赖列表，不认命令正文和描述', () => {
    const cases: Array<[string, boolean]> = [
      ['[Timer]\nUnit=backup.service\n', true],
      ['[Timer]\nUnit=backup\n', true],
      // 续行先接回同一行；值可以省略 .service 后缀。
      ['[Unit]\nWants=a.service b.service \\n    backup.service\n', true],
      ['[Unit]\nRequires=backup.timer\n', false],
      ['[Unit]\nUpholds=backup2.service\n', false],
      ['[Service]\nExecStart=/bin/backup.service\n', false],
      ['[Unit]\nDescription=runs backup.service daily\n', false],
    ];
    for (const [text, expected] of cases) {
      expect(unitTextDependsOn(text, 'backup.service')).toBe(expected);
    }
  });

  it('timer 显式指名别的 service 时，不把那个 service 当成自己的另一半', () => {
    // 删 timer 时跟着删 `Unit=` 指向的文件，会删掉别的 timer 也在用的 service。
    const runtime = new Map([['other.service', { active: 'active', sub: 'running' }]]);
    expect(stateOf('cron-a.timer', runtime, 'other.service')).toBe('running');
  });
});

describe('crontab', () => {
  it('跳过注释与环境变量，解析五字段与 @macro', () => {
    expect(parseCronLine('PATH=/usr/local/bin:/usr/bin')).toBeNull();
    expect(parseCronLine('# 0 4 * * * /bin/x')).toBeNull();
    expect(parseCronLine('0 4 * * * /usr/bin/node /tmp/backup.mjs')).toEqual({
      line: '0 4 * * * /usr/bin/node /tmp/backup.mjs',
      command: '/usr/bin/node /tmp/backup.mjs',
      name: 'node',
    });
    expect(parseCronLine('@reboot /home/u/run.sh --now')?.command).toBe('/home/u/run.sh --now');
    expect(parseCronLine('@reboot /home/u/run.sh --now')?.name).toBe('run.sh');
  });

  it('命令首个 token 在日程里也出现过时，命令起点仍取日程之后', () => {
    // 旧实现用 indexOf(首个命令 token, 若干字段位置) 定位起点，重名 token 会把起点退回日程段。
    const entry = parseCronLine('*/5 * * * * */5 /bin/a');
    expect(entry?.command).toBe('*/5 /bin/a');
  });

  it('id 由整行决定：同一行稳定，改一个字段就换 id', () => {
    const line = '0 4 * * * /usr/bin/node /tmp/backup.mjs';
    expect(cronEntryId(line)).toBe(cronEntryId(line));
    expect(cronEntryId(line)).not.toBe(cronEntryId('0 5 * * * /usr/bin/node /tmp/backup.mjs'));
  });

  it('删除只动目标行，保留其余行与末尾换行', () => {
    const text = 'MAILTO=""\n0 4 * * * /usr/bin/a\n  0 5 * * * /usr/bin/b\n';
    const result = removeCronLine(text, '0 5 * * * /usr/bin/b');
    expect(result.removed).toBe(true);
    expect(result.text).toBe('MAILTO=""\n0 4 * * * /usr/bin/a\n');
    expect(removeCronLine('0 4 * * * /bin/a\n', '0 5 * * * /bin/b')).toEqual({
      text: '0 4 * * * /bin/a\n',
      removed: false,
    });
  });

  it('同一行写两遍时按出现序号删：删第 2 处不动第 1 处', () => {
    // 两条相同的行各自前面可以有不同环境赋值，是两个不同的任务。
    const text = 'MODE=one\n0 4 * * * /bin/a\nMODE=two\n0 4 * * * /bin/a\n';
    expect(removeCronLine(text, '0 4 * * * /bin/a', 1)).toEqual({
      text: 'MODE=one\n0 4 * * * /bin/a\nMODE=two\n',
      removed: true,
    });
    // 序号超出实际出现数时不动表格，宁可不删也不误删。
    expect(removeCronLine(text, '0 4 * * * /bin/a', 5).removed).toBe(false);
    expect(removeCronLine(text, '0 4 * * * /bin/a', 5).text).toBe(text);
  });

  it('parseCrontab 汇总有效行', () => {
    expect(parseCrontab('MAILTO=""\n\n0 4 * * * /bin/a\n@reboot /bin/b\n')).toHaveLength(2);
  });

  it('同一行写两遍也能分别列出，id 不撞车', async () => {
    // 面板按 id 索引条目，撞车的第二条会在列表里被前一条顶掉。
    const adapter = createCrontabAdapter({
      exec: async () => ({ stdout: '@reboot /bin/sync\n@reboot /bin/sync\n', failed: false }),
    });
    const items = await adapter.scan();
    expect(items).toHaveLength(2);
    expect(new Set(items.map((item) => item.id)).size).toBe(2);
    expect(items.map((item) => item.name)).toEqual(['sync', 'sync']);
    // `@reboot` 是开机跑一次，不是定时：同一条 cron 行要按开机归类。
    expect(items.map((item) => item.trigger)).toEqual(['startup', 'startup']);
  });

  it('删除写了两遍的同一行时只删所选那条，另一条连同它的环境留下', async () => {
    // 旧行为按行内容删，总是删第一处：删第二条会把第一条（另一套环境）删掉，
    // 第二条反而继续跑。
    const table = {
      text: 'MODE=one\n0 4 * * * /bin/a\nMODE=two\n0 4 * * * /bin/a\n',
    };
    const adapter = createCrontabAdapter({
      exec: async (_file, args, options) => {
        if (args[0] === '-l') return { stdout: table.text, failed: false };
        table.text = options?.input ?? '';
        return { stdout: '', failed: false };
      },
    });
    const items = await adapter.scan();
    const second = items.map((item) => item.id).find((id) => id !== cronEntryId('0 4 * * * /bin/a'));
    expect(second).toBeDefined();
    await adapter.remove(second!);
    expect(table.text).toBe('MODE=one\n0 4 * * * /bin/a\nMODE=two\n');
  });

  it('两个删除并发时按表排队，不会把刚删掉的行写回来', async () => {
    // 整表读改写的固有风险：两个请求同时拿到同一份旧快照，后写的就会覆盖先写的。
    const table = { text: '0 4 * * * /bin/a\n0 5 * * * /bin/b\n' };
    const adapter = createCrontabAdapter({
      exec: async (file, args, options) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (args[0] === '-l') return { stdout: table.text, failed: false };
        table.text = options?.input ?? '';
        return { stdout: '', failed: false };
      },
    });
    await Promise.all([
      adapter.remove(cronEntryId('0 4 * * * /bin/a')),
      adapter.remove(cronEntryId('0 5 * * * /bin/b')),
    ]);
    expect(parseCrontab(table.text)).toHaveLength(0);
  });

  it('「立即运行」起不来时如实报错，不谎报已运行', async () => {
    // 旧实现 fire-and-forget：spawn 失败（命令不存在）时界面照样说已运行。
    const adapter = createCrontabAdapter({
      exec: async () => ({ stdout: '0 4 * * * /bin/absent\n', failed: false }),
      launch: async () => {
        throw new Error('spawn /bin/absent ENOENT');
      },
    });
    await expect(adapter.run(cronEntryId('0 4 * * * /bin/absent'))).rejects.toThrow('ENOENT');
  });

  /**
   * 下面三条锁的是同一类根因：「立即运行」必须在条目自己定义的那套执行上下文里跑。
   * crontab 的环境赋值（SHELL=、PATH=、自定义变量）是条目定义的一部分；丢掉它，
   * 命令就跑在另一套环境里（shell 不对、路径不对、变量为空），界面却报「已启动」。
   */
  it('「立即运行」按条目定义的环境执行：SHELL、PATH、自定义变量都带上', async () => {
    const launched: Array<CronExecution> = [];
    const adapter = createCrontabAdapter({
      exec: async () => ({
        stdout: 'PATH=/opt/bin:/usr/bin\nSHELL=/bin/bash\nFOO=bar\n0 4 * * * /opt/bin/task --go\n',
        failed: false,
      }),
      launch: async (execution) => {
        launched.push(execution);
      },
    });
    await adapter.run(cronEntryId('0 4 * * * /opt/bin/task --go'));
    expect(launched).toHaveLength(1);
    expect(launched[0].command).toBe('/opt/bin/task --go');
    expect(launched[0].shell).toBe('/bin/bash');
    expect(launched[0].env.SHELL).toBe('/bin/bash');
    expect(launched[0].env.PATH).toBe('/opt/bin:/usr/bin');
    expect(launched[0].env.FOO).toBe('bar');
    // 传给执行器的是 crond 的基础环境，不是条目里的原始赋值：
    // 原始赋值里没有 HOME/LOGNAME，直接传过去等于跑在另一套环境里。
    expect(launched[0].env.HOME).toBe(homedir());
    expect(launched[0].env.LOGNAME).toBeTruthy();
    expect(launched[0].cwd).toBe(homedir());
  });

  it('执行上下文是 crond 的基础环境，不是 Cindy 自己的环境', async () => {
    // crond 起任务时给的是固定环境（HOME、LOGNAME、PATH、SHELL），不继承谁的 shell；
    // crontab 里的赋值覆盖它。带着 Cindy 进程自己的环境去跑，跑的就不是用户写的那件事。
    process.env.__CRON_ENV_LEAK__ = 'from-cindy';
    try {
      const resolved = resolveCronEnvironment({ PATH: '/opt/bin', SHELL: '/bin/bash', FOO: 'bar' });
      expect(resolved.shell).toBe('/bin/bash');
      expect(resolved.env.PATH).toBe('/opt/bin');
      expect(resolved.env.FOO).toBe('bar');
      expect(resolved.env.HOME).toBe(homedir());
      expect(await resolveCronCwd({})).toBe(homedir());
      expect(resolved.env.__CRON_ENV_LEAK__).toBeUndefined();
      // 没有 crontab 赋值时是 crond 的基础环境，不是 Cindy 进程的值。
      const bare = resolveCronEnvironment({});
      expect(bare.shell).toBe('/bin/sh');
      // PATH 来自 crond 那套系统环境（PAM 的 /etc/environment），不是 Cindy 进程的 PATH：
      // 带着 Cindy 的完整 PATH 会掩盖「这条命令在 cron 环境下根本找不到」。
      expect(bare.env.PATH).not.toBe(process.env.PATH);
      expect(resolveCronEnvironment({}, { PATH: '/usr/local/bin:/usr/bin' }).env.PATH).toBe(
        '/usr/local/bin:/usr/bin',
      );
    } finally {
      delete process.env.__CRON_ENV_LEAK__;
    }
  });

  it('基础环境里 LOGNAME 由 crond 说了算，Linux 上没有 USER', () => {
    // crond 强制 LOGNAME=真实用户名，crontab 改不动；Linux 上 crond 自己不设 USER，
    // crontab 里写 USER= 只是普通变量，照传（BSD/macOS 才另设 USER）。
    const resolved = resolveCronEnvironment({ LOGNAME: 'zzz', USER: 'yyy' });
    expect(resolved.env.LOGNAME).toBe(userInfo().username);
    if (process.platform === 'darwin') expect(resolved.env.USER).toBe(userInfo().username);
    else expect(resolved.env.USER).toBe('yyy');
  });

  it('系统环境整份照搬，条目赋值再覆盖，只有 LOGNAME 是 crond 强制的', async () => {
    // crond 给任务的是 PAM 那份系统环境（/etc/environment 等），不是挑几个键近似：
    // 少给一个变量（JAVA_HOME 之类），原本能被 cron 正常执行的脚本就可能跑不成。
    const systemEnv = {
      PATH: '/usr/local/bin:/usr/bin',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      JAVA_HOME: '/opt/jdk',
    };
    const resolved = resolveCronEnvironment({ FOO: 'bar' }, systemEnv);
    expect(resolved.env.JAVA_HOME).toBe('/opt/jdk');
    // LANG 与 LC_ALL 同时存在时两个都留着：优先级由 libc 决定，不能在这里替它选。
    expect(resolved.env.LANG).toBe('C.UTF-8');
    expect(resolved.env.LC_ALL).toBe('C.UTF-8');
    // 条目的赋值覆盖系统那一份。
    expect(resolveCronEnvironment({ JAVA_HOME: '/opt/other' }, systemEnv).env.JAVA_HOME).toBe(
      '/opt/other',
    );
    // 只有 LOGNAME 由 crond 强制，条目改不动。
    expect(resolveCronEnvironment({ LOGNAME: 'zzz' }, systemEnv).env.LOGNAME).toBe(
      userInfo().username,
    );
    // SHELL 由 crond 自己定（crontab 的 SHELL=，没有就是 /bin/sh），不来自 PAM。
    expect(resolveCronEnvironment({}, { SHELL: '/bin/zsh' }).shell).toBe('/bin/sh');
    // 工作目录跟的是生效后的 HOME。
    expect(await resolveCronCwd(resolveCronEnvironment({}, { HOME: homedir() }).env)).toBe(homedir());
  });

  it('条目自己的语言环境赋值不被 Cindy 进程的环境覆盖', () => {
    // 基础环境先建立、条目赋值后覆盖：条目写了 LANG 就以条目为准
    // （crontab 里写 `LANG=zh_CN.UTF-8` 是用户明确要的语言环境）。
    const previous = process.env.LANG;
    process.env.LANG = 'C.UTF-8';
    try {
      const resolved = resolveCronEnvironment({ LANG: 'zh_CN.UTF-8' });
      expect(resolved.env.LANG).toBe('zh_CN.UTF-8');
      // 条目没写时用系统那一份（crond 的 PAM 环境），不是 Cindy 会话里的 locale。
      expect(resolveCronEnvironment({}, { LANG: 'C.UTF-8' }).env.LANG).toBe('C.UTF-8');
      expect(resolveCronEnvironment({}).env.LANG).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.LANG;
      else process.env.LANG = previous;
    }
  });

  it('命令按 crond 的规则切开：% 之后那段走 stdin，不进命令行', () => {
    // crond 在第一个未被转义的 % 处切开：前面交给 shell，后面喂给 stdin。
    expect(splitCronCommand('backup.sh %data')).toEqual({ command: 'backup.sh', stdin: 'data\n' });
    expect(splitCronCommand('backup.sh')).toEqual({ command: 'backup.sh' });
    // 命令部分：cron 只认 `\%`（字面 %，且不切分）与 `\\`（并成一个）；
    // 其它反斜杠原样留给 shell —— `\;` 被提前解成 `;` 会让命令多执行一条。
    expect(splitCronCommand('a\\%b').command).toBe('a%b');
    expect(splitCronCommand('a\\\\b').command).toBe('a\\b');
    expect(splitCronCommand('a\\;b').command).toBe('a\\;b');
    expect(splitCronCommand('a\\\\\\;b').command).toBe('a\\\\;b');
    // 输入部分：\% → %，\\ 保留两个，% → 换行，末尾非空补一个换行。
    expect(splitCronCommand('x%in\\%put').stdin).toBe('in%put\n');
    expect(splitCronCommand('x%in\\\\put').stdin).toBe('in\\\\put\n');
    expect(splitCronCommand('z%a%%b').stdin).toBe('a\n\nb\n');
    expect(splitCronCommand('x%').stdin).toBe('');
  });

  it('「立即运行」把 % 之后那段喂给 stdin，不当参数传', async () => {
    // 用户写 `backup.sh %data`：crond 跑的是 backup.sh 且把 data 喂给 stdin。
    // 复现时把整行交给 shell，跑出来的就是另一件事。
    const launches: Array<{ command: string; stdin?: string }> = [];
    const adapter = createCrontabAdapter({
      exec: async () => ({
        stdout: '0 4 * * * /opt/bin/backup.sh %payload\n',
        failed: false,
      }),
      launch: async (execution) => {
        launches.push({ command: execution.command, stdin: execution.stdin });
      },
    });
    const [item] = await adapter.scan();
    await adapter.run(item.id);
    expect(launches).toEqual([{ command: '/opt/bin/backup.sh', stdin: 'payload\n' }]);
  });

  // 真起一次进程：生产的唯一路径就是 defaultLaunch，假 launch 只能证明参数被传对了，
  // 证明不了进程真的按那套环境、那个工作目录、那段 stdin 起来了。
  describe.skipIf(process.platform === 'win32')('「立即运行」真起进程', () => {
    it('按给定的环境、工作目录与 stdin 起进程', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'cron-run-'));
      try {
        // 写相对路径：文件落在 cwd 里，就证明工作目录真的是给定的那个
        // （比对 $PWD 的字符串在不同 shell 下形态不同，不可靠）。
        await defaultLaunch({
          shell: '/bin/sh',
          command: `printf '%s|%s' "$FOO" "$(cat)" > out.txt`,
          env: { ...(process.env as Record<string, string>), FOO: 'bar' },
          cwd: dir,
          stdin: 'from-stdin',
        });
        expect(await readFile(join(dir, 'out.txt'), 'utf8')).toBe('bar|from-stdin');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('任务不读 stdin 就退出时不产生未捕获异常', async () => {
      // 实测：大块输入 + 立刻退出的子进程会写管道失败（EOF/EPIPE），
      // 没接住就会变成主进程的未捕获异常。
      const dir = await mkdtemp(join(tmpdir(), 'cron-run-'));
      try {
        await defaultLaunch({
          shell: '/bin/sh',
          command: 'exit 0',
          env: { ...(process.env as Record<string, string>) },
          cwd: dir,
          stdin: 'x'.repeat(4 * 1024 * 1024),
        });
        // real-wait: 等 4MiB stdin 的子进程退出并把 EPIPE 冒泡成未捕获异常，假时钟等不到真实进程。
        await new Promise((resolve) => setTimeout(resolve, 50));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('命令里的 \\; 仍是转义，不会多执行一条命令', async () => {
      // 真机实测：cron 只认 `\%` 与 `\\`，`\;` 原样留给 shell。把反斜杠提前吃掉，
      // `echo safe ; touch marker` 就变成两条命令——复现出来的行为和 cron 不一样。
      const dir = await mkdtemp(join(tmpdir(), 'cron-escape-'));
      const marker = join(dir, 'marker');
      try {
        await defaultLaunch({
          shell: '/bin/sh',
          command: `echo safe \\; touch ${marker}`,
          env: { ...(process.env as Record<string, string>) },
          cwd: dir,
        });
        await expect(readFile(marker, 'utf8')).rejects.toThrow();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('命令里的 \\" 原样传给 shell', async () => {
      // 真机实测：`\"` 属于 shell 的转义，cron 不碰它；提前吃掉会让引号不再成对。
      const dir = await mkdtemp(join(tmpdir(), 'cron-quote-'));
      try {
        await defaultLaunch({
          shell: '/bin/sh',
          command: 'printf \'%s\' \\"quoted\\" > out.txt',
          env: { ...(process.env as Record<string, string>) },
          cwd: dir,
        });
        expect(await readFile(join(dir, 'out.txt'), 'utf8')).toBe('"quoted"');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it('环境赋值按位置生效：只对它之后的条目有效', () => {
    // vixie-cron 语义：赋值对其后的所有条目生效，前面的条目不受影响。
    const entries = parseCrontab('0 4 * * * /bin/a\nFOO=bar\n0 5 * * * /bin/b\n');
    expect(entries[0].env.FOO).toBeUndefined();
    expect(entries[1].env.FOO).toBe('bar');
  });

  it('命令里的变量由 shell 在执行时展开，解析层不预展开', async () => {
    // 预展开会让 needle 变成展开后的文本，而历史里存的是用户写的原文；
    // 更重要的是预展开等于替 shell 做变量替换，未定义变量会变成空串、跑到错误路径。
    const adapter = createCrontabAdapter({
      exec: async () => ({
        stdout: 'BACKUP_ROOT=/home/u/backup\n0 4 * * * $BACKUP_ROOT/run.sh --daily\n',
        failed: false,
      }),
    });
    const items = await adapter.scan();
    expect(items[0].command).toBe('$BACKUP_ROOT/run.sh --daily');
  });

  it('归属追溯词是这条定义本身，不是它跑的命令', async () => {
    // crontab 的条目没有名字，身份就是整行定义：写 crontab 的那次工具调用必然含这行。
    // 拿执行命令当追溯词是危险的：用户自己写了个同名命令，就会被算成 Cindy 留下的。
    const adapter = createCrontabAdapter({
      exec: async () => ({
        stdout: 'BACKUP_ROOT=/home/u/backup\n0 4 * * * $BACKUP_ROOT/run.sh --daily\n',
        failed: false,
      }),
    });
    const items = await adapter.scan();
    expect(items[0].attributionNeedles).toEqual(['0 4 * * * $BACKUP_ROOT/run.sh --daily']);
  });
});

describe('systemd 动作契约（真目录 + 假 systemctl）', () => {
  /**
   * 这两个用例锁的是「删除」的两条根因类别：
   * - 删定义前必须先停执行面，否则 disable 之后进程还活着（页面说删了，进程还在）。
   * - 只删能确认属于这个 timer 的文件；显式指名别的 service 时不得连带删它。
   */
  async function withUnits(
    units: Record<string, string>,
    overrides: { reload?: () => Promise<void>; stopCode?: number } = {},
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'host-daemons-'));
    for (const [name, body] of Object.entries(units)) {
      const path = join(dir, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body, 'utf8');
    }
    const commands: string[][] = [];
    const adapter = createSystemdUserAdapter({
      dir,
      exec: async (command, args) => {
        commands.push([command, ...args]);
        return args.includes('stop') && overrides.stopCode !== undefined
          ? { stdout: '', failed: true, code: overrides.stopCode }
          : { stdout: '', failed: false };
      },
      reload: overrides.reload ?? (async () => {}),
    });
    const cleanup = () => rm(dir, { recursive: true, force: true });
    return { adapter, commands, dir, cleanup };
  }

  it('归属追溯词是 unit 名，不是 ExecStart', async () => {
    // unit 名是这条定义的身份，启用它的那条命令必然提到它。
    // ExecStart 当追溯词会让任意通用命令撞上就把用户的 unit 算成 Cindy 留下的。
    const { adapter, cleanup } = await withUnits({
      'cron-a.timer': '[Timer]\nUnit=cron-a.service\nOnCalendar=hourly\n',
      'cron-a.service': '[Service]\nExecStart=/usr/local/bin/backup.sh --daily\n',
    });
    try {
      const items = await adapter.scan();
      // 两半都上报（service 由编排层决定合并与否），追溯词断言只看 timer 那半。
      const timer = items.find((item) => item.id === 'systemd-user:cron-a.timer');
      expect(timer?.attributionNeedles).toEqual(['cron-a.timer']);
    } finally {
      await cleanup();
    }

    const windows = toRawHostDaemon({
      id: '\\backup',
      name: 'backup',
      state: 'Ready',
      triggers: 'MSFT_TaskLogonTrigger',
      exec: 'C:\\ops\\backup.exe',
      args: '--daily',
      definitionMtimeMs: 1,
      lastRunAtMs: null,
    });
    expect(windows.attributionNeedles).toEqual(['backup']);
  });

  it('两半都上报：service 带上指向它的 timer 名单（合并裁决在编排层）', async () => {
    // 扫描时丢条目会让两半都不可见：用户后来手加的 timer（未归属）会把 Cindy 建的
    // service 也一起藏掉，用户就停不了、删不了。适配器只带出配对事实，裁决在编排层。
    const { adapter, cleanup } = await withUnits({
      'daily.timer': '[Timer]\nUnit=backup.service\nOnCalendar=daily\n',
      'backup.service': '[Service]\nExecStart=/usr/local/bin/backup.sh\n',
      'standalone.service': '[Service]\nExecStart=/bin/true\n',
    });
    try {
      const items = await adapter.scan();
      expect(items.map((item) => item.id)).toEqual([
        'systemd-user:backup.service',
        'systemd-user:daily.timer',
        'systemd-user:standalone.service',
      ]);
      const backup = items.find((item) => item.id === 'systemd-user:backup.service');
      expect(backup?.pairedTimerIds).toEqual(['systemd-user:daily.timer']);
      // 没被任何 timer 指名的 service、timer 自己，都不带配对名单。
      expect(items.find((item) => item.id === 'systemd-user:standalone.service')?.pairedTimerIds).toBeUndefined();
      expect(items.find((item) => item.id === 'systemd-user:daily.timer')?.pairedTimerIds).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  it('删 timer 先停执行面；执行面被别的 timer 指名时留在盘上', async () => {
    const { adapter, commands, dir, cleanup } = await withUnits({
      'cron-a.timer': '[Timer]\nUnit=shared.service\nOnCalendar=hourly\n',
      'cron-b.timer': '[Timer]\nUnit=shared.service\nOnCalendar=daily\n',
      'shared.service': '[Service]\nExecStart=/bin/true\n',
    });
    try {
      await adapter.scan();
      await adapter.remove('systemd-user:cron-a.timer');
      // 停执行面必须在 disable 之前，否则 disable 只停 timer、进程仍在。
      const acts = commands.filter((c) => c.includes('stop') || c.includes('disable'));
      expect(acts).toEqual([
        ['systemctl', '--user', 'stop', 'shared.service'],
        ['systemctl', '--user', 'disable', '--now', 'cron-a.timer'],
      ]);
      // 共享的执行面不是这一个 timer 的东西，删它等于删另一个 timer 的定义。
      await expect(stat(join(dir, 'shared.service'))).resolves.toBeTruthy();
    } finally {
      await cleanup();
    }
  });

  it('timer 指名的 service 与自己不同名：没别的单元在用也不连带删', async () => {
    // 不同名的 service 是另一份定义，这个 timer 只是借用它；删 timer 不等于替它的主人做主。
    const { adapter, dir, cleanup } = await withUnits({
      'cron-a.timer': '[Timer]\nUnit=shared.service\nOnCalendar=hourly\n',
      'shared.service': '[Service]\nExecStart=/bin/true\n',
    });
    try {
      await adapter.scan();
      await adapter.remove('systemd-user:cron-a.timer');
      await expect(stat(join(dir, 'cron-a.timer'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(join(dir, 'shared.service'))).resolves.toBeTruthy();
    } finally {
      await cleanup();
    }
  });

  it('执行面未加载（stop 返回 5）时停与删都不算失败；真停不下来则不删', async () => {
    const units = { 'orphan.timer': '[Timer]\nOnCalendar=hourly\n' };
    const orphan = await withUnits(units, { stopCode: 5 });
    const stuck = await withUnits(units, { stopCode: 1 });
    try {
      // WSL2 实测：timer 指向的 service 没加载时 `systemctl stop` 返回 5，没有任何实例在跑。
      // 把它当失败，指向已删 service 的孤儿 timer 就永远删不掉。
      await orphan.adapter.scan();
      await orphan.adapter.stop('systemd-user:orphan.timer');
      await orphan.adapter.remove('systemd-user:orphan.timer');
      await expect(stat(join(orphan.dir, 'orphan.timer'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await stuck.adapter.scan();
      await expect(
        stuck.adapter.remove('systemd-user:orphan.timer'),
      ).rejects.toThrow('could not be stopped');
      await expect(stat(join(stuck.dir, 'orphan.timer'))).resolves.toBeTruthy();
    } finally {
      await orphan.cleanup();
      await stuck.cleanup();
    }
  });

  it('默认同名配对的执行面，被别的单元使用时不连带删除；没人用才跟着删', async () => {
    const own = {
      'backup.timer': '[Timer]\nOnCalendar=hourly\n',
      'backup.service': '[Service]\nExecStart=/bin/true\n',
    };
    // 「在用」不只有 Unit=：硬依赖、开机启用建的依赖目录，删掉执行面都会让它们启动失败。
    const users: Record<string, string> = {
      'daily.timer': '[Timer]\nUnit=backup.service\nOnCalendar=daily\n',
      'report.service': '[Unit]\nRequires=backup.service\n[Service]\nExecStart=/bin/true\n',
      'default.target.wants/backup.service': 'symlink\n',
    };
    for (const [name, body] of Object.entries(users)) {
      const { adapter, dir, cleanup } = await withUnits({ ...own, [name]: body });
      try {
        await adapter.scan();
        await adapter.remove('systemd-user:backup.timer');
        // 删的是这一项自己；执行面留着，下次扫描还能把它列出来、还能删。
        await expect(stat(join(dir, 'backup.timer'))).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(stat(join(dir, 'backup.service'))).resolves.toBeTruthy();
      } finally {
        await cleanup();
      }
    }

    // 对照：执行面确实只属于这一项时，不留下没人认领、页面上再也删不掉的文件。
    const { adapter, dir, cleanup } = await withUnits(own);
    try {
      await adapter.scan();
      await adapter.remove('systemd-user:backup.timer');
      await expect(stat(join(dir, 'backup.service'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await cleanup();
    }
  });

  it('daemon-reload 失败时在 unlink 之前报错，不留半删状态', async () => {
    const { adapter, dir, cleanup } = await withUnits(
      { 'cron-a.timer': '[Timer]\nOnCalendar=hourly\n' },
      {
        reload: async () => {
          throw new Error('systemd could not reload units');
        },
      },
    );
    try {
      await adapter.scan();
      await expect(adapter.remove('systemd-user:cron-a.timer')).rejects.toThrow(
        'could not reload',
      );
      // 文件还在，下次扫描能把它找回来。
      await expect(stat(join(dir, 'cron-a.timer'))).resolves.toBeTruthy();
    } finally {
      await cleanup();
    }
  });
});

describe('launchd 动作契约（真目录 + 假 launchctl）', () => {
  // macOS 本机没有环境：动作只锁「失败不报成功」这类结果，不冒充 launchctl 的行为。
  const LABEL = 'com.example.probe';
  const plist: Record<string, string> = {
    [`${LABEL}.plist`]: JSON.stringify({ Label: LABEL, Program: '/bin/true' }),
  };

  async function withAgents(ctl: (args: string[]) => ExecResult | undefined) {
    const dir = await mkdtemp(join(tmpdir(), 'host-daemons-'));
    for (const name of Object.keys(plist)) await writeFile(join(dir, name), '<plist/>', 'utf8');
    const commands: string[][] = [];
    const adapter = createLaunchAgentsAdapter({
      dir,
      exec: async (command, args) => {
        commands.push([command, ...args]);
        // plutil 读的是盘上真实存在的那个文件。
        if (command === 'plutil') {
          return { stdout: plist[basename(args.at(-1) ?? '')] ?? '', failed: false };
        }
        return ctl(args) ?? { stdout: '', failed: false };
      },
    });
    return { adapter, commands, dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
  }

  it('已加载的 agent 卸载失败时不删文件；本来就没加载的 agent 直接删', async () => {
    const stuck = await withAgents((args) =>
      args[0] === 'bootout' ? { stdout: '', failed: true } : undefined,
    );
    // `launchctl list <Label>` 非 0 = 没加载。
    const notLoaded = await withAgents((args) =>
      args[0] === 'list' && args.length === 2 ? { stdout: '', failed: true } : undefined,
    );
    try {
      await expect(stuck.adapter.remove(`launch-agent:${LABEL}`)).rejects.toThrow(
        'could not be unloaded',
      );
      await expect(stat(join(stuck.dir, `${LABEL}.plist`))).resolves.toBeTruthy();

      await notLoaded.adapter.remove(`launch-agent:${LABEL}`);
      expect(notLoaded.commands.some((c) => c[1] === 'bootout')).toBe(false);
      await expect(stat(join(notLoaded.dir, `${LABEL}.plist`))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await stuck.cleanup();
      await notLoaded.cleanup();
    }
  });

  it('归属追溯词是 Label 与 plist 文件名，不是 Program', async () => {
    // Label 与 plist 文件名是这条定义的身份，写文件 / load / bootstrap 它的那条命令
    // 必然提到其中之一。Program 当追溯词会让任意通用命令撞上就把用户的 LaunchAgent
    // 算成 Cindy 留下的。
    const { adapter, cleanup } = await withAgents(() => undefined);
    try {
      const items = await adapter.scan();
      expect(items[0].attributionNeedles).toEqual([LABEL, 'com.example.probe.plist']);
    } finally {
      await cleanup();
    }
  });

  it('bootstrap 之后 kickstart 仍失败时不报成功', async () => {
    let kickstarts = 0;
    const started = await withAgents(
      (args) =>
        args[0] === 'kickstart' && ++kickstarts === 1 ? { stdout: '', failed: true } : undefined,
    );
    const failed = await withAgents(
      (args) => (args[0] === 'kickstart' ? { stdout: '', failed: true } : undefined),
    );
    try {
      await started.adapter.run(`launch-agent:${LABEL}`);
      expect(kickstarts).toBe(2);
      await expect(failed.adapter.run(`launch-agent:${LABEL}`)).rejects.toThrow(
        'could not be started',
      );
    } finally {
      await started.cleanup();
      await failed.cleanup();
    }
  });
});

/**
 * 读失败 ≠ 没读到。清单层只有「扫描完整」才敢把没扫到的条目当作已删除，所以来源
 * 适配器必须把「读失败」和「本来就没有」分开：后者才是空表。
 */
describe('来源适配器：读失败和空表分开报', () => {
  const scanCrontab = (result: ExecResult) =>
    createCrontabAdapter({ exec: async () => result }).scan();

  it('crontab：读到空表或「没有 crontab」才算空，其余失败如实抛出', async () => {
    // Vixie cron 实测：没有 crontab 时以 1 退出并报「no crontab for <用户>」；没装 cron
    // 是命令起不来。其余失败（无权限、被信号结束）如果也当成空表，所有条目都会被
    // 当作已删除，归属记录清掉之后再也找不回来。
    await expect(scanCrontab({ stdout: '', failed: false })).resolves.toEqual([]);
    await expect(
      scanCrontab({ stdout: '', failed: true, code: 1, stderr: 'no crontab for someone' }),
    ).resolves.toEqual([]);
    await expect(
      scanCrontab({ stdout: '', failed: true, notInstalled: true }),
    ).resolves.toEqual([]);
    await expect(
      scanCrontab({
        stdout: '',
        failed: true,
        code: 1,
        stderr: '/var/spool/cron: Permission denied',
      }),
    ).rejects.toThrow('crontab -l failed (1)');
    await expect(scanCrontab({ stdout: '', failed: true })).rejects.toThrow(
      'crontab -l failed',
    );
  });

  async function expectDirHonesty(make: (dir: string) => { scan: () => Promise<unknown> }) {
    // EACCES 造不出来（测试不提权）：目录不存在 = 本来就没有；目录位置上放一个普通
    // 文件 = readdir 以非 ENOENT 的错误失败，等同于读不了。
    const base = await mkdtemp(join(tmpdir(), 'host-daemons-dir-'));
    const blocked = join(base, 'blocked');
    await writeFile(blocked, 'not a directory', 'utf8');
    try {
      await expect(make(join(base, 'absent')).scan()).resolves.toEqual([]);
      await expect(make(blocked).scan()).rejects.toThrow();
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }

  it('launchd：目录不存在才是没有 agent，读不了如实抛出', async () => {
    await expectDirHonesty(
      (dir) =>
        createLaunchAgentsAdapter({ dir, exec: async () => ({ stdout: '', failed: false }) }),
    );
  });

  it('systemd：目录不存在才是没有单元，读不了如实抛出', async () => {
    await expectDirHonesty(
      (dir) =>
        createSystemdUserAdapter({ dir, exec: async () => ({ stdout: '', failed: false }) }),
    );
  });

  it('launchd：运行状态读不到时如实报「未知」，且不挡住 plist 里的定义', async () => {
    const base = await mkdtemp(join(tmpdir(), 'host-daemons-jobs-'));
    const label = `com.cindy.unreadable.${process.pid}`;
    await writeFile(join(base, `${label}.plist`), '<plist/>', 'utf8');
    try {
      // launchctl 需要 GUI 上下文：宿主被 SSH 拉起时它会 not initialized。
      // 这种情况下清单不能整个不可用（连 plist 都读不到），也不能假装「没在运行」。
      const entries = await createLaunchAgentsAdapter({
        dir: base,
        exec: async (command) => {
          if (command === 'plutil') {
            return {
              stdout: JSON.stringify({ Label: label, Program: '/bin/sleep' }),
              failed: false,
            };
          }
          return { stdout: '', failed: true };
        },
      }).scan();
      expect(entries.map((entry) => entry.id)).toContain(`launch-agent:${label}`);
      expect(entries.find((entry) => entry.id === `launch-agent:${label}`)?.state).toBe('unknown');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('组合层：一个来源读不了不拖垮整张清单，并如实报出没读到的来源', async () => {
    const entry: RawHostDaemon = {
      id: 'cron-entry:a',
      name: 'a',
      kind: 'cron-entry',
      state: 'ready',
      trigger: 'schedule',
      command: '/bin/a',
      attributionNeedles: ['/bin/a'],
      definitionMtimeMs: null,
      lastRunAtMs: null,
      stoppable: false,
    };
    const noop = async () => {};
    const target = combineHostDaemonAdapters([
      {
        idPrefix: 'launch-agent:',
        scan: async () => {
          throw new Error('EACCES: permission denied');
        },
        stop: noop,
        run: noop,
        remove: noop,
      },
      { idPrefix: 'cron-entry:', scan: async () => [entry], stop: noop, run: noop, remove: noop },
    ]);

    expect(await target!.scan()).toEqual({ entries: [entry], unread: ['launch-agent:'] });
  });
});
