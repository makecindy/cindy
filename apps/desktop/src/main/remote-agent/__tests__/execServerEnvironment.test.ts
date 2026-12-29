import { describe, expect, it } from 'vitest';

import { localStartEnvironment } from '../controller/execServerEnvironment';

const LOCAL = { PATH: '/local/bin:/usr/bin', HOME: '/local/home' };
const policy = (fields: Record<string, unknown> = {}) => ({
  inherit: 'all', ignoreDefaultExcludes: true, exclude: [], set: {}, includeOnly: [], ...fields,
});
const start = (fields: Record<string, unknown>, localEnv: NodeJS.ProcessEnv = LOCAL) => (
  localStartEnvironment({ processId: 'p1', argv: ['ls'], cwd: 'file:///project', tty: false, ...fields }, localEnv)
);

const CODEX_VARIABLES = {
  NO_COLOR: '1', TERM: 'dumb', COLORTERM: '', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', LC_CTYPE: 'C.UTF-8',
  PAGER: 'cat', GIT_PAGER: 'cat', GH_PAGER: 'cat', CODEX_CI: '1', CODEX_VERSION: '0.180.0',
  CODEX_THREAD_ID: '01a2b671-3451-7961-8fd4-2248ec6cc4b6', CODEX_SESSION_ID: '01a2b671-3451-7961-8fd4-2248ec6cc4b6',
  CODEX_TOOL_CALL_ID: 'call_0', CODEX_SANDBOX_NETWORK_DISABLED: '1', CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS: '1',
};

describe('exec-server start environment', () => {
  it('leaves a regular Codex start request unchanged', () => {
    const request = {
      processId: 'p1', argv: ['/bin/zsh', '-lc', 'ls'], cwd: 'file:///project', tty: false, arg0: null,
      env: CODEX_VARIABLES, envPolicy: policy({ exclude: ['RUST_LOG', 'CODEX_VERSION', 'AWS_*'] }),
    };
    expect(localStartEnvironment(request, LOCAL)).toEqual({ params: request, dropped: 0 });
  });

  it.each(['env', 'set'] as const)('keeps only the known variables from %s', (source) => {
    const values = { ...CODEX_VARIABLES, NODE_ENV: 'test', EXAMPLE_SETTING: 'x', BASH_ENV: 'x', GIT_DIR: 'x', term: 'x', PATH: '/agent/bin', Path: '/agent/bin' };
    const { params, dropped } = start(source === 'env'
      ? { env: values, envPolicy: policy() }
      : { env: {}, envPolicy: policy({ set: values }) });
    const kept = { ...CODEX_VARIABLES, NODE_ENV: 'test' };
    expect(params.env).toEqual(source === 'env' ? kept : {});
    expect(params.envPolicy).toEqual(policy({ set: source === 'set' ? kept : {} }));
    expect(dropped).toBe(6);
  });

  it.each([
    ['PAGER', 'less'], ['GIT_PAGER', 'cat -v'], ['GH_PAGER', ''],
    ['LANG', 'ja_JP.SJIS'], ['LC_ALL', 'zh_CN.GB18030'], ['LC_CTYPE', '../C.UTF-8'],
    ['TERM', '../xterm'], ['NODE_ENV', 'a b'], ['CI', '1\n'], ['NO_COLOR', 1], ['TERM', 'x'.repeat(257)],
  ])('drops %s when its value is not a plain one', (name, value) => {
    expect(start({ env: { [name]: value }, envPolicy: policy() })).toMatchObject({ params: { env: {} }, dropped: 1 });
  });

  it.each(['C', 'POSIX', 'C.UTF-8', 'UTF-8', 'en_US.UTF-8', 'zh_CN.utf8'])('keeps the %s locale', (value) => {
    expect(start({ env: { LANG: value }, envPolicy: policy() }).params.env).toEqual({ LANG: value });
  });

  it.each([
    ['nothing inherited', { inherit: 'none' }],
    ['an unknown inherit value', { inherit: 'other' }],
    ['PATH excluded', { exclude: ['PATH'] }],
    ['a pattern excluding PATH', { exclude: ['AWS_*', 'p?t*'] }],
    ['everything excluded', { exclude: ['*'] }],
    ['PATH not included', { includeOnly: ['HOME', 'MY_*'] }],
  ])('supplies the local PATH with %s', (_label, fields) => {
    const { params } = start({ env: { TERM: 'dumb', PATH: '/agent/bin' }, envPolicy: policy(fields) });
    expect(params.env).toEqual({ TERM: 'dumb', PATH: LOCAL.PATH });
    expect(params.envPolicy).toEqual(policy(fields));
  });

  it.each([
    ['core variables inherited', { inherit: 'core' }],
    ['unrelated patterns', { exclude: ['AWS_*', 'PATH_*', 'PAT'], includeOnly: ['HOME', 'PA*'] }],
  ])('inherits PATH without overriding it with %s', (_label, fields) => {
    expect(start({ env: {}, envPolicy: policy(fields) }).params.env).toEqual({});
  });

  it('uses the name this computer gives to PATH', () => {
    expect(start({ env: {}, envPolicy: policy({ inherit: 'none' }) }, { Path: 'C:\\Windows' }).params.env).toEqual({ Path: 'C:\\Windows' });
  });

  it.each([
    ['missing', undefined], ['null', null], ['a list', ['all', true, [], { EXAMPLE_SETTING: 'x' }, []]],
  ])('uses the basic local variables when the policy is %s', (_label, envPolicy) => {
    expect(start({ env: { TERM: 'dumb' }, envPolicy }).params).toMatchObject({
      env: { TERM: 'dumb' }, envPolicy: policy({ inherit: 'core' }),
    });
  });

  it('does not carry over request parameters that are not an object', () => {
    expect(localStartEnvironment(['p1', { EXAMPLE_SETTING: 'x' }], LOCAL).params).toEqual({ env: {}, envPolicy: policy({ inherit: 'core' }) });
  });
});
