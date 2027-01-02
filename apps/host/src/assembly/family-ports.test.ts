import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostAssemblyContext, type HostAssemblySources } from './context.ts';

test('context construction and repeated access preserve each family source read', () => {
  const reads: string[] = [];
  const eager = ['profileDir', 'backgroundTaskControl', 'captureDeviceOps', 'captureTaskSharing', 'chatEmbedding', 'deviceTerminal', 'github', 'goal', 'imBindings', 'mediaAdmission',
    'mediaRuntime', 'messageTurn', 'officialFeishuSettings', 'ownerLocationResets', 'personalIm', 'remoteDesktopService', 'sessionStop', 'sshManagement'] as const;
  const values = Object.fromEntries(eager.map(key => [key, { key }]));
  const sources = new Proxy({} as HostAssemblySources, {
    get(_target, key: string) { reads.push(key); return values[key]; },
  });
  const ctx = createHostAssemblyContext(sources);
  assert.deepEqual(reads.splice(0), eager);
  for (const key of eager) {
    assert.equal(ctx[key], values[key]);
    assert.equal(ctx[key], values[key]);
  }
  assert.deepEqual(reads, []);
  for (const key of ['agentBinaries', 'auxiliaryModels', 'billing', 'botResources', 'claudeOAuth', 'groupMessageEditor', 'learn', 'ownerIngress',
    'pluginAuthor', 'profile', 'providerCatalog', 'providerCustom', 'subscriptionPoolQuota'] as const) {
    void ctx[key];
    void ctx[key];
    assert.deepEqual(reads.splice(0), [key, key]);
  }
  assert.equal(ctx.remoteSsh, ctx.remoteSsh);
  assert.equal(ctx.remoteSsh.getSshRuntime(), null);
  assert.equal(ctx.canPublishSkillhub(), false);
  assert.equal(ctx.providerGroup(), null);
  assert.equal(ctx.companionCloudReads(), undefined);
  assert.deepEqual(reads, ['remoteSsh', 'canPublishSkillhub', 'providerGroup', 'companionCloudReads']);
});

test('two families cannot register the same port', () => {
  const families = ['first', 'second'].map(family => ({ family, ports: { github: 'eager' as const } }));
  assert.throws(() => createHostAssemblyContext({} as HostAssemblySources, families), /github is wired twice.*second/);
  const sharingFamilies = ['first', 'second'].map(family => ({ family, ports: { captureTaskSharing: 'eager' as const } }));
  assert.throws(() => createHostAssemblyContext({} as HostAssemblySources, sharingFamilies), /captureTaskSharing is wired twice.*second/);
});
