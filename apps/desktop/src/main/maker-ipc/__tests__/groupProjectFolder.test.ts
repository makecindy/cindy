import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createGroupAssistantTasks } from '../groupAssistantTask.js';
import type { ChatAssistantSessionRecord } from '../chatServerWorkspaces.js';
import { createGroupProjectFolders, findRepositoriesFolders, findRepositoryFolders, folderRepositories, requestRepositories, requestRepository } from '../groupProjectFolder.js';

const cindyRepo = { kind: 'github' as const, repo: 'makecindy/cindy' };
const room = { id: 'room', name: 'Cindy', project: cindyRepo };
const options = { botId: 'bot', isCurrent: () => true };
describe('group execution project', () => {
  it('names a folder\'s repositories with a fork\'s upstream first', () => {
    expect(folderRepositories([
      { name: 'origin', url: 'git@github.com:me/cindy.git' }, { name: 'mirror', url: 'https://gitlab.com/me/cindy.git' },
      { name: 'upstream', url: 'https://github.com/makecindy/cindy' }, { name: 'backup', url: 'https://github.com/MakeCindy/Cindy.git' },
    ])).toEqual([cindyRepo, { kind: 'github', repo: 'me/cindy' }, { kind: 'git', host: 'gitlab.com', path: 'me/cindy' }]);
    expect(folderRepositories([{ name: 'origin', url: 'ssh://git@gitlab.example.com:2222/Platform/tools/cindy.git' }, { name: 'cnb', url: 'git@cnb.cool:org/name.git' }]))
      .toEqual([{ kind: 'git', host: 'gitlab.example.com', path: 'Platform/tools/cindy' }, { kind: 'git', host: 'cnb.cool', path: 'org/name' }]);
    expect(folderRepositories([{ name: 'origin', url: '/srv/git/cindy.git' }])).toEqual([]);
  });

  it('returns all distinct registered checkouts, including forks', async () => {
    const read = { isMainCheckout: async () => true,
      remotes: async (dir: string) => ({ '/work/fork': ['https://github.com/me/cindy.git', 'git@github.com:makecindy/cindy.git'],
        '/work/other': ['https://github.com/someone/else.git'], '/work/older': ['https://github.com/makecindy/cindy'] } as Record<string, string[]>)[dir] ?? [] };
    expect(await findRepositoryFolders(['/work/fork', '/work/other', '/work/older'], cindyRepo, read))
      .toEqual(['/work/fork', '/work/older'].map(dir => path.resolve(dir)));
  });

  it('uses the executing buddy for missing or ambiguous repositories, and no project if it has none', async () => {
    const matches = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(['/a', '/b']).mockResolvedValueOnce([]);
    const executorProject = vi.fn().mockResolvedValueOnce('/buddy').mockResolvedValueOnce('/buddy').mockResolvedValueOnce(null);
    const folders = createGroupProjectFolders({ chosen: () => null, findRegistered: matches, executorProject });
    expect((await folders.forWork(room, options)).dir).toBe('/buddy');
    expect((await folders.forWork(room, options)).dir).toBe('/buddy');
    expect((await folders.forWork(room, options)).dir).toBeNull();
    expect(executorProject).toHaveBeenCalledWith('bot');
  });

  it('uses an explicit binding before the request, and a unique repository URL before the buddy', async () => {
    let chosen: string | null = '/bound';
    const findRegistered = vi.fn(async () => ['/dev']);
    const folders = createGroupProjectFolders({ chosen: () => chosen, findRegistered,
      validate: async dir => ({ ok: true, dir }), executorProject: async () => '/buddy' });
    const request = requestRepository('查一下 https://github.com/makecindy/cindy/pull/42');
    expect(request).toEqual(cindyRepo);
    expect((await folders.forWork({ id: 'r' }, { ...options, request })).dir).toBe('/bound');
    expect(findRegistered).not.toHaveBeenCalled();
    chosen = null;
    expect((await folders.forWork({ id: 'r' }, { ...options, request })).dir).toBe('/dev');
    expect(requestRepository('Cindy 插件断了')).toBeNull();
    expect(requestRepository('https://github.com/a/b https://github.com/c/d')).toBeNull();
  });
  it('keeps the topic’s project on follow-up and changes it for a new repository request', async () => {
    const records: Record<string, ChatAssistantSessionRecord> = {};
    const ensureSession = vi.fn(async (input: { sessionId?: string; title: string; projectDir: string | null }) =>
      ({ ok: true as const, sessionId: input.sessionId ?? input.projectDir! }));
    const folders = createGroupProjectFolders({ chosen: () => null, validate: async dir => ({ ok: true, dir }),
      executorProject: async () => '/buddy', findRegistered: async repo => repo.kind === 'github' ? ['/' + repo.repo] : [] });
    const tasks = createGroupAssistantTasks({ folders, ensureSession, current: () => true, groupChannel: () => '群聊',
      store: () => ({ read: () => records, save: value => Object.assign(records, value) }) });
    const group = { id: 'g', name: 'Group' };
    const follow = (text: string) => tasks.forRequest(group, () => true, 'topic', requestRepository(text));
    expect((await follow('https://github.com/a/one/issues/1')).sessionId).toBe('/a/one');
    expect((await follow('再看一下')).sessionId).toBe('/a/one');
    expect((await follow('https://github.com/b/two')).sessionId).toBe('/b/two');
    expect((await tasks.forRequest(group, () => true, 'other-topic')).sessionId).toBe('/buddy');
  });

  it('keeps the project and task across ordinary web links and GitHub non-repository pages', async () => {
    const records: Record<string, ChatAssistantSessionRecord> = {};
    let created = 0;
    const ensureSession = vi.fn(async (input: { sessionId?: string; title: string; projectDir: string | null }) =>
      ({ ok: true as const, sessionId: input.sessionId ?? `task-${++created}` }));
    const findRegistered = vi.fn(async (repo: { kind: 'github'; repo: string } | { kind: 'git'; host: string; path: string }) => {
      if (repo.kind === 'github' && repo.repo === 'makecindy/cindy') return ['/work/cindy'];
      if (repo.kind === 'github' && repo.repo === 'integrations/terraform-provider-github') return ['/work/terraform-provider-github'];
      if (repo.kind === 'github' && repo.repo === 'customer-stories/test') return ['/work/customer-stories-test'];
      if (repo.kind === 'github' && repo.repo === 'watching/demo') return ['/work/watching-demo'];
      if (repo.kind === 'git' && repo.host === 'gitlab.example.com' && repo.path === 'team/app') return ['/work/app'];
      return [];
    });
    const folders = createGroupProjectFolders({ chosen: () => null, validate: async dir => ({ ok: true, dir }),
      executorProject: async () => null, findRegistered });
    const tasks = createGroupAssistantTasks({ folders, ensureSession, current: () => true, groupChannel: () => '群聊',
      store: () => ({ read: () => records, save: value => Object.assign(records, value) }) });
    const group = { id: 'g', name: 'Group' };
    const follow = (text: string) => tasks.forRequest(group, () => true, 'topic', requestRepositories(text));

    const initial = await follow('看一下 https://github.com/makecindy/cindy/pull/42');
    expect(initial.sessionId).toBe('task-1');
    expect(records['g:thread:topic']?.projectDir).toBe('/work/cindy');

    for (const text of [
      '按这个改 https://docs.google.com/document/d/abc/edit',
      '参考 https://example.feishu.cn/docx/AbCdEf123/xyz',
      '先看 https://example.com/blog/release-notes',
      '检查 https://github.com/settings/tokens',
      '看下看板 https://github.com/orgs/makecindy/projects/1',
      '待办 https://github.com/issues/assigned',
      '评审 https://github.com/pulls/review-requested',
      '发现 https://github.com/explore/email',
      '标签 https://github.com/topics/typescript',
      '市场 https://github.com/marketplace/actions/checkout',
      '功能 https://github.com/features/copilot',
      '通知 https://github.com/notifications/beta',
      '赞助 https://github.com/sponsors/makecindy',
      '企业 https://github.com/enterprise/startups',
      '搜索 https://github.com/search/advanced',
      '关于 https://github.com/about/careers',
      '价格 https://github.com/pricing/calculator',
      '登录 https://github.com/login/oauth/authorize',
      '注册 https://github.com/signup/free',
      '应用 https://github.com/apps/dco',
      '云开发 https://github.com/codespaces/new',
      '导入 https://github.com/new/import',
      '活动 https://github.com/events/universe',
      '活动 https://github.com/events/universe 和 https://docs.google.com/document/d/abc/edit',
      '附件 https://github.com/user-attachments/assets/11111111-2222-4333-8444-555555555555',
      '附件 https://github.com/user-attachments/assets/11111111-2222-4333-8444-555555555555 和 https://docs.google.com/document/d/abc/edit',
      '对话 https://github.com/copilot/c/12345678-1234-4123-8123-1234567890ab',
      '对话 https://github.com/copilot/c/12345678-1234-4123-8123-1234567890ab 和 https://docs.google.com/document/d/abc/edit',
      '模型 https://github.com/models/catalog 和 https://docs.google.com/document/d/abc/edit',
      '继续',
    ]) {
      const next = await follow(text);
      expect(next.sessionId, text).toBe('task-1');
      expect(records['g:thread:topic']?.projectDir, text).toBe('/work/cindy');
    }

    const switched = await follow('改看自建仓库 https://gitlab.example.com/team/app/-/merge_requests/12');
    expect(switched.sessionId).toBe('task-2');
    expect(records['g:thread:topic']?.projectDir).toBe('/work/app');

    const switchedIntegrations = await follow('改看 https://github.com/integrations/terraform-provider-github/pull/1');
    expect(switchedIntegrations.sessionId).toBe('task-3');
    expect(records['g:thread:topic']?.projectDir).toBe('/work/terraform-provider-github');

    const switchedCustomerStories = await follow('改看 https://github.com/customer-stories/test');
    expect(switchedCustomerStories.sessionId).toBe('task-4');
    expect(records['g:thread:topic']?.projectDir).toBe('/work/customer-stories-test');

    const switchedWatching = await follow('改看 https://github.com/watching/demo');
    expect(switchedWatching.sessionId).toBe('task-5');
    expect(records['g:thread:topic']?.projectDir).toBe('/work/watching-demo');

    const unregisteredGithub = await follow('再看 https://github.com/other/unregistered/pull/9');
    expect(unregisteredGithub.sessionId).toBe('task-6');
    expect(records['g:thread:topic']?.projectDir).toBeNull();
  });

  it('resolves a real repository alongside ordinary doc or GitHub non-repo links and preserves ambiguity across real repos', async () => {
    const findRegistered = vi.fn(async (repo: { kind: 'github'; repo: string } | { kind: 'git'; host: string; path: string }) => {
      if (repo.kind === 'github' && repo.repo === 'makecindy/cindy') return ['/work/cindy'];
      if (repo.kind === 'github' && repo.repo === 'actions/checkout') return ['/work/checkout'];
      if (repo.kind === 'github' && repo.repo === 'integrations/terraform-provider-github') return ['/work/terraform-provider-github'];
      if (repo.kind === 'github' && repo.repo === 'customer-stories/test') return ['/work/customer-stories-test'];
      if (repo.kind === 'github' && repo.repo === 'watching/demo') return ['/work/watching-demo'];
      if (repo.kind === 'git' && repo.host === 'gitlab.example.com' && repo.path === 'team/app') return ['/work/app'];
      if (repo.kind === 'git' && repo.host === 'gitlab.example.com' && repo.path === 'team/dup') return ['/work/dup-a', '/work/dup-b'];
      return [];
    });
    const folders = createGroupProjectFolders({ chosen: () => null, validate: async dir => ({ ok: true, dir }),
      executorProject: async () => '/buddy', findRegistered });
    const run = (text: string) => folders.forWork({ id: 'r' }, { ...options, request: requestRepositories(text) });

    expect(await run('看一下 https://github.com/makecindy/cindy/pull/42 按这个改 https://docs.google.com/document/d/abc/edit'))
      .toEqual({ dir: '/work/cindy', auto: true, continueConversation: false });
    expect(await run('看 https://github.com/makecindy/cindy/pull/42 和 https://www.github.com/ORGS/makecindy/projects/1'))
      .toEqual({ dir: '/work/cindy', auto: true, continueConversation: false });
    expect(await run('看一下 https://gitlab.example.com/team/app/-/merge_requests/12 参考 https://example.feishu.cn/docx/xyz/1'))
      .toEqual({ dir: '/work/app', auto: true, continueConversation: false });
    expect(await run('看一下 https://github.com/actions/checkout/pull/1'))
      .toEqual({ dir: '/work/checkout', auto: true, continueConversation: false });
    expect(await run('看一下 https://github.com/integrations/terraform-provider-github 参考 https://docs.google.com/document/d/abc/edit'))
      .toEqual({ dir: '/work/terraform-provider-github', auto: true, continueConversation: false });
    expect(await run('看一下 https://github.com/customer-stories/test'))
      .toEqual({ dir: '/work/customer-stories-test', auto: true, continueConversation: false });
    expect(await run('看一下 https://github.com/watching/demo'))
      .toEqual({ dir: '/work/watching-demo', auto: true, continueConversation: false });

    expect(await run('按这个改 https://docs.google.com/document/d/abc/edit'))
      .toEqual({ dir: '/buddy', auto: true, continueConversation: true });
    expect(await run('检查 https://github.com/settings/tokens'))
      .toEqual({ dir: '/buddy', auto: true, continueConversation: true });
    expect(await run('看下多副本自建仓 https://gitlab.example.com/team/dup/-/merge_requests/3'))
      .toEqual({ dir: '/buddy', auto: true, continueConversation: false });
    expect(await run('看下未登记 GitHub 仓 https://github.com/other/unregistered/pull/9'))
      .toEqual({ dir: '/buddy', auto: true, continueConversation: false });

    expect(await run('同时看 https://github.com/makecindy/cindy/pull/42 和 https://gitlab.example.com/team/app/-/merge_requests/12'))
      .toEqual({ dir: '/buddy', auto: true, continueConversation: true });

    findRegistered.mockClear();
    expect(await run('同时看 https://github.com/a/b 和 https://github.com/c/d'))
      .toEqual({ dir: '/buddy', auto: true, continueConversation: true });
    expect(findRegistered).not.toHaveBeenCalled();

    expect(requestRepository('https://github.com/settings/tokens')).toBeNull();
    expect(requestRepository('https://github.com/events/universe')).toBeNull();
    expect(requestRepository('https://github.com/user-attachments/assets/11111111-2222-4333-8444-555555555555')).toBeNull();
    expect(requestRepository('https://github.com/copilot/c/12345678-1234-4123-8123-1234567890ab')).toBeNull();
    expect(requestRepository('https://github.com/makecindy/cindy/pull/42 https://github.com/settings/tokens')).toEqual(cindyRepo);
  });

  it('scans registered projects once per resolution across multiple URL candidates', async () => {
    const dirs = ['/work/cindy', '/work/app', '/work/other'];
    const remotesByDir: Record<string, string[]> = {
      '/work/cindy': ['https://github.com/makecindy/cindy.git'],
      '/work/app': ['https://gitlab.example.com/team/app.git'],
      '/work/other': ['https://github.com/someone/else.git'],
    };
    const readRemotes = vi.fn(async (dir: string) => remotesByDir[dir] ?? []);
    const isMainCheckout = vi.fn(async () => true);
    const findRegisteredMany = vi.fn((repos: readonly ({ kind: 'github'; repo: string } | { kind: 'git'; host: string; path: string })[]) =>
      findRepositoriesFolders(dirs, repos, { remotes: readRemotes, isMainCheckout }));
    const folders = createGroupProjectFolders({
      chosen: () => null,
      findRegisteredMany,
      validate: async dir => ({ ok: true, dir }),
      executorProject: async () => '/buddy',
    });

    const docLinks = Array.from({ length: 10 }, (_, i) => `https://docs.google.com/document/d/doc-${i}/edit`).join(' ');
    expect(await folders.forWork({ id: 'r' }, { ...options, request: requestRepositories(docLinks) }))
      .toEqual({ dir: '/buddy', auto: true, continueConversation: true });
    expect(findRegisteredMany).toHaveBeenCalledTimes(1);
    expect(readRemotes).toHaveBeenCalledTimes(dirs.length);
    expect(isMainCheckout).not.toHaveBeenCalled();

    findRegisteredMany.mockClear();
    readRemotes.mockClear();
    isMainCheckout.mockClear();
    expect(await folders.forWork({ id: 'r' }, {
      ...options,
      request: requestRepositories(`看一下 https://github.com/makecindy/cindy/pull/42 ${docLinks}`),
    })).toEqual({ dir: path.resolve('/work/cindy'), auto: true, continueConversation: false });
    expect(findRegisteredMany).toHaveBeenCalledTimes(1);
    expect(readRemotes).toHaveBeenCalledTimes(dirs.length);
    expect(isMainCheckout).toHaveBeenCalledTimes(1);

    findRegisteredMany.mockClear();
    readRemotes.mockClear();
    expect(await folders.forWork({ id: 'r' }, {
      ...options,
      request: requestRepositories(`https://github.com/a/b https://github.com/c/d ${docLinks}`),
    })).toEqual({ dir: '/buddy', auto: true, continueConversation: true });
    expect(findRegisteredMany).not.toHaveBeenCalled();
    expect(readRemotes).not.toHaveBeenCalled();
  });

});
