import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorizeGroupTool, captureGroupTaskReportToken, readGroupToolSource, registerGroupToolAuthority, GroupToolAuthorizationError } from '../botGroupToolAuthorization.js';
import { setMainLocale } from '../../i18n.desktop.js';

const releases: Array<() => void> = [];
afterEach(() => { releases.splice(0).forEach(release => release()); setMainLocale('en'); });

describe('live group tool authority', () => {
  it.each(['owner', 'tools'] as const)('allows self inspection with %s authority', async mode => {
    const validate = vi.fn(async () => {});
    releases.push(registerGroupToolAuthority('lane', { botId: 'bot', mode, validate, isCurrent: () => true }));
    await expect(authorizeGroupTool('lane', 'bot', 'read-self')).resolves.toBeDefined();
    expect(validate).toHaveBeenCalledOnce();
    if (mode === 'tools') await expect(authorizeGroupTool('lane', 'bot', 'owner-action')).rejects.toMatchObject({ code: 'GROUP_AUTHORIZATION_REQUIRED' });
  });
  it('refuses persisted lanes, chat-only grants and another bot identity', async () => {
    await expect(authorizeGroupTool('lane', 'bot', 'owner-action')).rejects.toThrow();
    releases.push(registerGroupToolAuthority('lane', { botId: 'bot', mode: 'chat', validate: async () => {}, isCurrent: () => true }));
    await expect(authorizeGroupTool('lane', 'bot', 'read-self')).rejects.toThrow();
    releases.push(registerGroupToolAuthority('lane', { botId: 'bot', mode: 'owner', validate: async () => {}, isCurrent: () => true }));
    await expect(authorizeGroupTool('lane', 'other-bot', 'owner-action')).rejects.toThrow();
  });
  it('rejects stale completion after a new runtime replaces the same lane', async () => {
    let complete!: () => void;
    const oldRelease = registerGroupToolAuthority('lane', { botId: 'bot', mode: 'owner', isCurrent: () => true,
      validate: () => new Promise<void>(resolve => { complete = resolve; }) });
    releases.push(oldRelease);
    const pending = authorizeGroupTool('lane', 'bot', 'owner-action');
    releases.push(registerGroupToolAuthority('lane', { botId: 'bot', mode: 'owner', isCurrent: () => true, validate: async () => {} }));
    oldRelease(); complete();
    await expect(pending).rejects.toThrow();
    await expect(authorizeGroupTool('lane', 'bot', 'owner-action')).resolves.toBeDefined();
  });
  it('rechecks revocation and refuses authority after the execution ends', async () => {
    let live = true;
    let revoked = false;
    releases.push(registerGroupToolAuthority('lane', { botId: 'bot', mode: 'owner', isCurrent: () => live,
      validate: async () => { if (revoked) throw new GroupToolAuthorizationError(); } }));
    const authority = await authorizeGroupTool('lane', 'bot', 'owner-action');
    live = false; expect(authority.assertCurrent).toThrow();
    live = true; revoked = true;
    await expect(authority.refresh()).rejects.toThrow();
    revoked = false;
    await expect(authorizeGroupTool('lane', 'bot', 'owner-action')).rejects.toThrow();
  });
  it('cannot refresh an old operation using a replacement execution for the same lane', async () => {
    const grant = { botId: 'bot', mode: 'owner' as const, isCurrent: () => true, validate: async () => {} };
    releases.push(registerGroupToolAuthority('lane', grant));
    const old = await authorizeGroupTool('lane', 'bot', 'owner-action');
    releases.push(registerGroupToolAuthority('lane', { ...grant }));
    await expect(old.refresh()).rejects.toThrow();
    await expect(authorizeGroupTool('lane', 'bot', 'owner-action')).resolves.toBeDefined();
  });
  it('refreshes the selected execution when another client starts in the same lane', async () => {
    const grant = { botId: 'bot', mode: 'owner' as const, isCurrent: () => true };
    const validateFirst = vi.fn(async () => {});
    const validateSecond = vi.fn(async () => {});
    releases.push(registerGroupToolAuthority('lane', { ...grant, validate: validateFirst }, 'first'));
    const first = await authorizeGroupTool('lane', 'bot', 'owner-action');
    releases.push(registerGroupToolAuthority('lane', { ...grant, validate: validateSecond }, 'second'));
    validateFirst.mockRejectedValueOnce(new GroupToolAuthorizationError());
    await expect(first.refresh()).rejects.toMatchObject({ code: 'GROUP_AUTHORIZATION_REQUIRED' });
    expect(validateFirst).toHaveBeenCalledTimes(2);
    expect(validateSecond).not.toHaveBeenCalled();
    await expect(authorizeGroupTool('lane', 'bot', 'owner-action', 'second')).resolves.toBeDefined();
  });
  it('denies transient failures but retries validation on the same live execution', async () => {
    const validate = vi.fn().mockRejectedValueOnce(new Error('network timeout')).mockResolvedValue(undefined);
    releases.push(registerGroupToolAuthority('lane', { botId: 'bot', mode: 'owner', isCurrent: () => true, validate }));
    await expect(authorizeGroupTool('lane', 'bot', 'owner-action')).rejects.toMatchObject({ code: 'GROUP_AUTHORIZATION_UNAVAILABLE' });
    await expect(authorizeGroupTool('lane', 'bot', 'owner-action')).resolves.toBeDefined();
    expect(validate).toHaveBeenCalledTimes(2);
  });
  it.each(['en', 'zh-CN', 'zh-TW', 'ja', 'ko'] as const)('localizes a denied call in %s', async locale => {
    setMainLocale(locale);
    expect(new GroupToolAuthorizationError(true).message).not.toContain('groupTools.');
    await expect(authorizeGroupTool('unregistered', 'bot', 'owner-action')).rejects.toMatchObject({
      code: 'GROUP_AUTHORIZATION_REQUIRED', message: expect.not.stringContaining('groupTools.'),
    });
  });

  it('captures a reporting-only token for owner and tools modes while keeping readGroupToolSource owner-only', () => {
    const ownerSource = { groupId: 'group-1', name: 'Group' };
    const onOwnerTask = vi.fn();
    releases.push(registerGroupToolAuthority('owner-lane', {
      botId: 'bot', mode: 'owner', sourceGroup: ownerSource, validate: async () => {}, isCurrent: () => true,
      onTaskCreated: onOwnerTask,
    }));
    expect(readGroupToolSource('owner-lane')).toEqual(ownerSource);
    const ownerToken = captureGroupTaskReportToken('owner-lane');
    expect(ownerToken?.isCurrent()).toBe(true);
    ownerToken?.report({ taskId: 't-owner', deviceId: null, title: 'Owner', resumed: true });
    expect(onOwnerTask).toHaveBeenCalledWith({ taskId: 't-owner', deviceId: null, title: 'Owner', resumed: true });

    let toolsLive = true;
    const onToolsTask = vi.fn();
    const releaseTools = registerGroupToolAuthority('tools-lane', {
      botId: 'bot', mode: 'tools', sourceGroup: ownerSource, validate: async () => {}, isCurrent: () => toolsLive,
      onTaskCreated: onToolsTask,
    });
    releases.push(releaseTools);
    expect(readGroupToolSource('tools-lane')).toBeUndefined();
    const toolsToken = captureGroupTaskReportToken('tools-lane');
    expect(toolsToken?.isCurrent()).toBe(true);
    toolsToken?.report({ taskId: 't-tools', deviceId: null, title: 'Guest resumed', resumed: true });
    expect(onToolsTask).toHaveBeenCalledWith({ taskId: 't-tools', deviceId: null, title: 'Guest resumed', resumed: true });

    toolsLive = false;
    expect(toolsToken?.isCurrent()).toBe(false);
    toolsToken?.report({ taskId: 't-stale', deviceId: null, title: 'Stale', resumed: true });
    expect(onToolsTask).toHaveBeenCalledTimes(1);

    releases.push(registerGroupToolAuthority('chat-lane', {
      botId: 'bot', mode: 'chat', sourceGroup: ownerSource, validate: async () => {}, isCurrent: () => true,
    }));
    expect(captureGroupTaskReportToken('chat-lane')).toBeNull();
  });

  it('invalidates a captured reporting token once a replacement execution registers on the same lane', () => {
    const onFirst = vi.fn();
    const onSecond = vi.fn();
    releases.push(registerGroupToolAuthority('shared-lane', {
      botId: 'bot', mode: 'tools', validate: async () => {}, isCurrent: () => true, onTaskCreated: onFirst,
    }));
    const firstToken = captureGroupTaskReportToken('shared-lane');
    releases.push(registerGroupToolAuthority('shared-lane', {
      botId: 'bot', mode: 'tools', validate: async () => {}, isCurrent: () => true, onTaskCreated: onSecond,
    }));
    expect(firstToken?.isCurrent()).toBe(false);
    firstToken?.report({ taskId: 'late', deviceId: null, title: 'Late', resumed: true });
    expect(onFirst).not.toHaveBeenCalled();
    expect(onSecond).not.toHaveBeenCalled();
  });
});

it.each(['chat', 'tools', 'revoked', 'transport', 'stale', 'report-fails'])('keeps the original %s denial and reports only validation failures', async condition => {
  const onDenied = vi.fn(async (_error: GroupToolAuthorizationError) => { if (condition === 'report-fails') throw new Error('report unavailable'); });
  releases.push(registerGroupToolAuthority('notice-lane', {
    botId: 'bot', mode: condition === 'chat' ? 'chat' : condition === 'tools' ? 'tools' : 'owner',
    isCurrent: () => condition !== 'stale', onDenied,
    validate: async () => {
      if (condition === 'transport') throw new Error('private test-only transport detail');
      throw new GroupToolAuthorizationError();
    },
  }));
  await expect(authorizeGroupTool('notice-lane', 'bot', 'owner-action')).rejects.toMatchObject({
    code: condition === 'transport' ? 'GROUP_AUTHORIZATION_UNAVAILABLE' : 'GROUP_AUTHORIZATION_REQUIRED',
  });
  await Promise.resolve();
  if (['chat', 'tools', 'stale'].includes(condition)) expect(onDenied).not.toHaveBeenCalled();
  else {
    expect(onDenied).toHaveBeenCalledOnce();
    expect(onDenied.mock.calls[0][0]).toBeInstanceOf(GroupToolAuthorizationError);
    expect(onDenied.mock.calls[0][0].message).not.toContain('private test-only');
  }
});
