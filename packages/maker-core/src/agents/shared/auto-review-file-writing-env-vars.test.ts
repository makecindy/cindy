import { describe, expect, it } from 'vitest';
import { classifyShellCommand, isReadOnlyShellInspectionCommand } from './auto-review.js';

const roots = ['/repo'];
const opts = { platform: 'darwin' as const };

const GIT_TRACE_VARIABLES = [
  'GIT_TRACE',
  'GIT_TRACE_SETUP',
  'GIT_TRACE_PERFORMANCE',
  'GIT_TRACE_REFS',
  'GIT_TRACE_PACK_ACCESS',
  'GIT_TRACE_PACKET',
  'GIT_TRACE_PACKFILE',
  'GIT_TRACE_CURL',
  'GIT_TRACE_WORKING_TREE_ENCODING',
  'GIT_TRACE_SHALLOW',
  'GIT_TRACE_FSMONITOR',
  'GIT_TRACE_BARE',
  'GIT_TRACE2',
  'GIT_TRACE2_PERF',
  'GIT_TRACE2_EVENT',
];

const NON_FILE_TRACE_VALUES = ['0', '1', '2', 'true', 'TRUE', 'false', 'FALSE', ''];

describe('GIT_TRACE 与 SSLKEYLOGFILE 环境变量赋值需要送审', () => {
  it.each(GIT_TRACE_VARIABLES)('%s 赋值路径在各种写法下都送审', (name) => {
    for (const command of [
      `${name}=/tmp/trace.log git status`,
      `${name}='/tmp/trace.log' git status`,
      `${name}="/tmp/trace.log" git status`,
      `LANG=C ${name}=/tmp/trace.log git status`,
      `GIT_TRACE=1 ${name}=/tmp/trace.log git status`,
      `env ${name}=/tmp/trace.log git status`,
      `env LANG=C "${name}=/tmp/trace.log" git status`,
      `command env ${name}=/tmp/trace.log git status`,
      `(${name}=/tmp/trace.log git status)`,
      `( ${name}=/tmp/trace.log git status )`,
      `{ ${name}=/tmp/trace.log git status; }`,
      `pwd && ${name}=/tmp/trace.log git status`,
      `pwd;${name}=/tmp/trace.log git status`,
      `pwd\n${name}=/tmp/trace.log git status`,
      `export ${name}=/tmp/trace.log; git status`,
      `(export ${name}=/tmp/trace.log && git status)`,
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
      expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(false);
    }
  });

  it('GIT_TRACE 系列非常规输出取值和引号/转义拼接写法均送审', () => {
    for (const command of [
      'GIT_TRACE=~/trace.log git status',
      'GIT_TRACE=C:/tmp/trace.log git status',
      'GIT_TRACE=3 git status',
      'GIT_TRACE=$TRACE_OUT git status',
      'GIT_TRACE=${TRACE_OUT} git status',
      'GIT_TRACE="${TRACE_OUT:-1}" git status',
      'GIT_TRACE2=/tmp/trace-dir git status',
      'GIT_TRACE2=af_unix:/tmp/trace.sock git status',
      'GIT_TRACE2_EVENT=af_unix:stream:/tmp/trace.sock git status',
      "GIT_TR'A'CE=/tmp/trace.log git status",
      'GIT_TR"A"CE=/tmp/trace.log git status',
      'GIT_TR\\ACE=/tmp/trace.log git status',
      "GIT_TRACE=''/'tmp/trace.log' git status",
      'GIT_TRACE=1/tmp/trace.log git status',
      'GIT_TRACE=1\\ /tmp/trace.log git status',
      'GIT_TRACE=\\1 git status',
      'GIT_TRACE=1$OUT git status',
      'GIT_TRACE=1* git status',
      'GIT_TRACE_CUSTOM=/tmp/trace.log git status',
      'GIT_TRACE2_CUSTOM=/tmp/trace.log git status',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
      expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(false);
    }
  });

  it('SSLKEYLOGFILE 在各种赋值和写法下都送审', () => {
    for (const command of [
      'SSLKEYLOGFILE=/tmp/keys.log curl -s https://example.com',
      'SSLKEYLOGFILE=keys.log curl -s https://example.com',
      'SSLKEYLOGFILE=1 curl -s https://example.com',
      'SSLKEYLOGFILE=0 curl -s https://example.com',
      'SSLKEYLOGFILE=false curl -s https://example.com',
      "SSLKEYLOGFILE='/tmp/keys.log' curl -s https://example.com",
      'LANG=C SSLKEYLOGFILE=/tmp/keys.log curl -s https://example.com',
      'env SSLKEYLOGFILE=/tmp/keys.log curl -s https://example.com',
      'env "SSLKEYLOGFILE=/tmp/keys.log" curl -s https://example.com',
      'command env SSLKEYLOGFILE=/tmp/keys.log curl -s https://example.com',
      '(SSLKEYLOGFILE=/tmp/keys.log curl -s https://example.com)',
      '{ SSLKEYLOGFILE=/tmp/keys.log curl -s https://example.com; }',
      'pwd && SSLKEYLOGFILE=/tmp/keys.log curl -s https://example.com',
      'pwd;SSLKEYLOGFILE=/tmp/keys.log curl -s https://example.com',
      'pwd\nSSLKEYLOGFILE=/tmp/keys.log curl -s https://example.com',
      'export SSLKEYLOGFILE=/tmp/keys.log; curl -s https://example.com',
      "SSLKEY'LOG'FILE=/tmp/keys.log curl -s https://example.com",
      'SSLKEY\\LOGFILE=/tmp/keys.log curl -s https://example.com',
      'SSLKEYLOGFILE=/tmp/keys.log git status',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt');
      expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(false);
    }
  });

  it.each(GIT_TRACE_VARIABLES)('%s 取不写文件的开关值时维持放行', (name) => {
    for (const value of NON_FILE_TRACE_VALUES) {
      for (const command of [
        `${name}=${value} git status`,
        `LANG=C ${name}=${value} git status`,
        `env ${name}=${value} git status`,
        `(${name}=${value} git status)`,
      ]) {
        expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
        if (!command.startsWith('env ')) {
          expect(isReadOnlyShellInspectionCommand(command, roots, opts), command).toBe(true);
        }
      }
    }
  });

  it('布尔型跟踪选项、普通只读命令和搜索变量名维持放行', () => {
    for (const command of [
      'git status',
      'git log -n 5',
      'curl -s https://example.com',
      'GIT_TRACE_REDACT=0 git status',
      'GIT_TRACE_REDACT=false git status',
      'GIT_TRACE_CURL_NO_DATA=1 git status',
      'GIT_TRACE2_BRIEF=1 git status',
      'GIT_TRACE2_PERF_BRIEF=true git status',
      'GIT_TRACE2_EVENT_BRIEF=false git status',
      'GIT_TRACE=1 GIT_TRACE_SETUP=1 git status',
      'GIT_TRACER=/tmp/trace.log git status',
      'MY_GIT_TRACE=/tmp/trace.log git status',
      'echo $GIT_TRACE',
      'rg GIT_TRACE src',
      'rg "GIT_TRACE=" src',
      "grep -n 'GIT_TRACE=' src/a.sh",
      'rg SSLKEYLOGFILE src',
      'rg "SSLKEYLOGFILE=" src',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('auto-approve');
    }
  });

  it.each(['GIT_TRACE', 'GIT_TRACE2_EVENT', 'SSLKEYLOGFILE'])('%s 的值带引号时不影响同一命令里更高风险操作的判断', (name) => {
    for (const value of ["'rg '", '"grep "', "' -m '", '" --body "', "'x'"]) {
      const quote = value[0]!;
      for (const command of [
        `${name}=${value} sudo id # ${quote}`,
        `env ${name}=${value} sudo id # ${quote}`,
        `LANG=C ${name}=${value} sudo id # ${quote}`,
      ]) {
        expect(classifyShellCommand(command, roots, opts), command).toBe('prompt-each-time');
      }
    }
  });

  it('列出全部环境变量的命令带有这些赋值时仍每次确认', () => {
    for (const command of [
      'env GIT_TRACE=/tmp/trace.log',
      'GIT_TRACE=/tmp/trace.log env',
      'env SSLKEYLOGFILE=/tmp/keys.log',
      'SSLKEYLOGFILE=/tmp/keys.log env',
      'GIT_TRACE=/tmp/trace.log printenv',
    ]) {
      expect(classifyShellCommand(command, roots, opts), command).toBe('prompt-each-time');
    }
  });
});
