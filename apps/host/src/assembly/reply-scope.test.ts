import assert from 'node:assert/strict';
import test from 'node:test';

import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { expectedReplyChannels, type FamilyExpectation, familyExpectationProblems, readFamilyExpectationFiles } from '../test-support/family-expectations.ts';
import type { HostFamilyAssembly, HostReplyScopeClaim } from './context.ts';
import { createHostReplyScopes, HOST_FAMILY_ASSEMBLY, HOST_INLINE_REPLY_SCOPES } from './manifest.ts';
import { captureReplyIdentity } from './reply-scope.ts';

test('a reply identity holds only while every source still returns what it returned at capture', () => {
  const values = { database: 'db-1', authorization: 7 };
  const current = captureReplyIdentity(() => values.database, () => values.authorization);
  assert.equal(current(), true);
  values.authorization = 8;
  assert.equal(current(), false, 'one changed source refuses the reply');
  values.authorization = 7;
  values.database = 'db-2';
  assert.equal(current(), false);
  assert.equal(captureReplyIdentity()(), true, 'no family identity: only the route owner check applies');
});

test('the registry answers each claimed channel with its own captured scope and leaves others unscoped', () => {
  const claimed = new Set([...HOST_INLINE_REPLY_SCOPES, ...HOST_FAMILY_ASSEMBLY].filter(c => c.replyChannels).map(c => c.family));
  const [family, other] = Object.keys(HOST_IPC_FAMILIES).filter(name => !claimed.has(name));
  const [first, second] = HOST_IPC_FAMILIES[family].map(entry => entry.channel);
  let generation = 0;
  const captured: [unknown, string][] = [];
  const ctx = testAssemblyContext();
  const claim: HostFamilyAssembly = {
    family, resultFields: {}, bind: () => ({}), replyChannels: [first],
    replyScope: (given, channel) => { captured.push([given, channel]); return captureReplyIdentity(() => generation); },
  };
  const scopes = createHostReplyScopes(ctx, [claim]);
  const scope = scopes(first)!;
  assert.deepEqual(captured, [[ctx, first]]);
  generation += 1;
  assert.equal(scope(), false, 'captured at admission, not again at reply time');
  assert.equal(scopes(second), undefined);
  assert.equal(scopes(HOST_IPC_FAMILIES[other][0].channel), undefined);
  for (const inline of HOST_INLINE_REPLY_SCOPES) {
    for (const channel of inline.replyChannels) assert.equal(typeof scopes(channel), 'function', channel);
  }
  assert.deepEqual(HOST_INLINE_REPLY_SCOPES.flatMap(c => c.replyChannels).sort(),
    ['builtin-api-key-has', 'builtin-api-key-remove', 'builtin-api-key-store',
      'maker:schedule:feishu-delivery', 'maker:schedule:list-cost-summaries', 'maker:schedule:list-templates', 'maker:schedule:script-capability-status',
      'skillhub:delete-published', 'skillhub:set-published-visibility', 'skillhub:set-published-visibility:v2']);
});

test('the production manifest registers SSH install and prepare replies and tracks their runtime identity', () => {
  let runtime = Object.create(null);
  const ctx = testAssemblyContext({ remoteSsh: { getSshRuntime: () => runtime } });
  const scopes = createHostReplyScopes(ctx);
  const install = scopes('maker:remote-ssh:install-agent');
  const prepare = scopes('maker:remote-ssh:prepare-codex-daemon');
  assert.ok(install && prepare);
  assert.equal(install(), true);
  assert.equal(prepare(), true);
  assert.equal(scopes('maker:remote-ssh:connect'), undefined);
  runtime = Object.create(null);
  assert.equal(install(), false);
  assert.equal(prepare(), false);
});

test('every git-github channel is registered with the GitHub family scope', () => {
  const github = HOST_FAMILY_ASSEMBLY.find(entry => entry.family === 'git-github')!;
  assert.deepEqual([...github.replyChannels ?? []].sort(), HOST_IPC_FAMILIES['git-github'].map(entry => entry.channel).sort());
});

test('all companion skill channels register one reply scope', () => {
  const resources = HOST_FAMILY_ASSEMBLY.find(entry => entry.family === 'bot-resources');
  assert.ok(resources);
  const channels = HOST_IPC_FAMILIES['bot-resources'].map(entry => entry.channel).sort();
  assert.deepEqual([...(resources.replyChannels ?? [])].sort(), channels);
  const ctx = testAssemblyContext();
  const scopes = createHostReplyScopes(ctx);
  for (const channel of channels) assert.equal(typeof scopes(channel), 'function', channel);
  assert.throws(() => createHostReplyScopes(ctx, [...HOST_FAMILY_ASSEMBLY, resources]), /has two reply scopes/);
});

test('each directory write is claimed only by the owner-location-resets family', () => {
  const family = 'owner-location-resets';
  const claims = [...HOST_FAMILY_ASSEMBLY, ...HOST_INLINE_REPLY_SCOPES];
  const channels = HOST_IPC_FAMILIES[family].map(entry => entry.channel).sort();
  assert.equal(channels.length, 6);
  assert.deepEqual([...(claims.find(entry => entry.family === family)?.replyChannels ?? [])].sort(), channels);
  for (const channel of channels) {
    assert.deepEqual(claims.filter(claim => claim.replyChannels?.includes(channel)).map(claim => claim.family), [family]);
  }
  assert.throws(() => createHostReplyScopes(testAssemblyContext(), HOST_FAMILY_ASSEMBLY, [{
    family: 'git-github', replyChannels: ['projects-root:reset'], replyScope: () => () => true,
  }]), /projects-root:reset has two reply scopes/);
});

function assertCompleteReplyFamily(family: string) {
  const entry = HOST_FAMILY_ASSEMBLY.find(item => item.family === family);
  assert.deepEqual([...entry?.replyChannels ?? []].sort(), HOST_IPC_FAMILIES[family].map(item => item.channel).sort(), family);
}

test('auxiliary model replies are scoped for every channel', () => {
  assertCompleteReplyFamily('maker-auxiliary-models');
});

test('provider auth replies are scoped for every channel', () => {
  assertCompleteReplyFamily('maker-provider-auth');
});

test('custom provider replies are scoped for every channel', () => {
  assertCompleteReplyFamily('provider-custom');
});

test('worktree lifecycle replies are scoped for every channel', () => {
  assertCompleteReplyFamily('worktree-lifecycle');
});

test('companion cloud replies are scoped for every channel', () => {
  const family = HOST_FAMILY_ASSEMBLY.find(entry => entry.family === 'companion-cloud');
  const channels = HOST_IPC_FAMILIES['companion-cloud'].map(entry => entry.channel).sort();
  assert.deepEqual([...family?.replyChannels ?? []].sort(), channels);
});

test('each family expectation file matches the production reply claims, and nothing else is scoped', () => {
  const files = readFamilyExpectationFiles();
  assert.deepEqual(familyExpectationProblems(files), []);
  const scopes = createHostReplyScopes(testAssemblyContext());
  const required = expectedReplyChannels(files);
  for (const channel of required) assert.equal(typeof scopes(channel), 'function', channel);
  for (const entries of Object.values(HOST_IPC_FAMILIES)) {
    for (const { channel } of entries) {
      if (!required.has(channel)) assert.equal(scopes(channel), undefined, channel);
    }
  }
});

test('a missing, stray or non-object expectation file, a channel two families expect, or a new family without a file fails', () => {
  const files = readFamilyExpectationFiles();
  const without = new Map(files);
  without.delete('remote-ssh.json');
  assert.ok(familyExpectationProblems(without).includes('missing expectation file remote-ssh.json'));
  assert.ok(familyExpectationProblems(new Map([...files, ['stray.json', {}]])).includes('unexpected expectation file stray.json'));
  for (const value of [false, 0, [], null, 'x']) {
    const replaced = new Map([...files, ['bot-directory.json', value as unknown as FamilyExpectation]]);
    assert.deepEqual(familyExpectationProblems(replaced), ['bot-directory.json must hold a JSON object'], JSON.stringify(value));
  }
  const ghosts = files.get('ghosts.json')!.replyChannels!;
  const twice = new Map([...files, ['ghosts.json', { replyChannels: [...ghosts, 'maker:remote-ssh:install-agent'].sort() }]]);
  assert.ok(familyExpectationProblems(twice).includes('maker:remote-ssh:install-agent is expected by two families (ghosts, remote-ssh)'));
  const added: HostFamilyAssembly = { family: 'added-family', resultFields: {}, bind: () => ({}) };
  const sources = { families: HOST_IPC_FAMILIES, manifest: [...HOST_FAMILY_ASSEMBLY, added], inline: HOST_INLINE_REPLY_SCOPES };
  assert.deepEqual(familyExpectationProblems(files, sources), ['missing expectation file added-family.json']);
  assert.deepEqual(familyExpectationProblems(files, { ...sources, manifest: HOST_FAMILY_ASSEMBLY, families: { ...HOST_IPC_FAMILIES, 'added-family': [] } }),
    ['missing expectation file added-family.json']);
});

test('each ghost projection and focus reply has one scope in the production assembly', () => {
  const ctx = testAssemblyContext();
  const scopes = createHostReplyScopes(ctx);
  const ghosts = HOST_FAMILY_ASSEMBLY.find(entry => entry.family === 'ghosts')!;
  for (const channel of ['ghosts:session-focused', 'ghosts:ui-prompts', 'ghosts:models:list']) {
    assert.equal(scopes(channel)?.(), true, channel);
  }
  assert.equal(scopes('ghosts:reload'), undefined);
  assert.throws(() => createHostReplyScopes(ctx, [...HOST_FAMILY_ASSEMBLY, ghosts]), /two reply scopes/);
});

test('each Learn channel is claimed only by the Learn family', () => {
  const scopedFamilies = HOST_FAMILY_ASSEMBLY.filter(entry => entry.replyChannels);
  const allClaims = [...scopedFamilies, ...HOST_INLINE_REPLY_SCOPES];
  const channels = HOST_IPC_FAMILIES.learn.map(entry => entry.channel).sort();
  assert.equal(channels.length, 6);
  const learn = scopedFamilies.find(entry => entry.family === 'learn')!;
  assert.deepEqual([...learn.replyChannels!].sort(), channels);
  for (const channel of channels) {
    assert.deepEqual(allClaims.filter(claim => claim.replyChannels?.includes(channel)).map(claim => claim.family), ['learn']);
  }
  const ctx = testAssemblyContext();
  assert.throws(() => createHostReplyScopes(ctx, HOST_FAMILY_ASSEMBLY, [{
    family: 'provider-custom', replyChannels: ['learn:apply'], replyScope: () => () => true,
  }]), /learn:apply has two reply scopes/);
});

test('every companion profile channel participates in the shared reply scope', () => {
  const manifest = HOST_FAMILY_ASSEMBLY.find(entry => entry.family === 'companion-profile')!;
  const channels = HOST_IPC_FAMILIES['companion-profile'].map(entry => entry.channel).sort();
  assert.deepEqual([...manifest.replyChannels ?? []].sort(), channels);
  const scopes = createHostReplyScopes(testAssemblyContext());
  for (const channel of channels) assert.equal(typeof scopes(channel), 'function', channel);
});

test('a channel claimed twice, outside its family, or a scope and channels not declared together stops startup', () => {
  const ctx = testAssemblyContext();
  const builtin = HOST_INLINE_REPLY_SCOPES.find(c => c.family === 'builtin-api-key')!;
  const again: HostFamilyAssembly = { ...builtin, resultFields: {}, bind: () => ({}) };
  assert.throws(() => createHostReplyScopes(ctx, [again]),
    /builtin-api-key-has has two reply scopes \(builtin-api-key, builtin-api-key\)/);
  const twice: HostReplyScopeClaim = { ...builtin, replyChannels: ['builtin-api-key-has', 'builtin-api-key-has'] };
  assert.throws(() => createHostReplyScopes(ctx, HOST_FAMILY_ASSEMBLY, [twice]), /two reply scopes/);
  const foreign = Object.keys(HOST_IPC_FAMILIES).find(name => name !== 'builtin-api-key')!;
  assert.throws(() => createHostReplyScopes(ctx, HOST_FAMILY_ASSEMBLY, [{ ...builtin, family: foreign }]),
    new RegExp(`${foreign} claims the reply scope of builtin-api-key-has, which is not its channel`));
  const declare = /must declare a reply scope together with its reply channels/;
  const unscoped = { family: 'builtin-api-key', resultFields: {}, bind: () => ({}), replyChannels: ['builtin-api-key-has'] };
  assert.throws(() => createHostReplyScopes(ctx, [unscoped as unknown as HostFamilyAssembly], []), declare);
  const scopeOnly = { family: 'maker-auxiliary-models', resultFields: {}, bind: () => ({}), replyScope: () => captureReplyIdentity() };
  assert.throws(() => createHostReplyScopes(ctx, [scopeOnly as unknown as HostFamilyAssembly], []), declare);
  assert.throws(() => createHostReplyScopes(ctx, [], [{ ...builtin, replyChannels: [] as unknown as HostReplyScopeClaim['replyChannels'] }]), declare);
  // @ts-expect-error the types pair them too: a scope without its channels does not compile.
  const typed: HostFamilyAssembly = { family: 'maker-auxiliary-models', resultFields: {}, bind: () => ({}), replyScope: () => captureReplyIdentity() };
  assert.ok(typed);
  const plain: HostFamilyAssembly = { family: 'maker-auxiliary-models', resultFields: {}, bind: () => ({}) };
  assert.equal(createHostReplyScopes(ctx, [plain], [])('builtin-api-key-has'), undefined);
  assert.doesNotThrow(() => createHostReplyScopes(ctx));
});

test('provider-group:command enters HOST_IPC_FAMILIES only together with its registered reply scope', async () => {
  const { PROVIDER_GROUP_COMMAND_CHANNEL, PROVIDER_GROUP_REPLY_SCOPE } = await import('../ipc-bindings/provider-group.ts');
  assert.deepEqual(PROVIDER_GROUP_REPLY_SCOPE.replyChannels, [PROVIDER_GROUP_COMMAND_CHANNEL]);
  const family = Object.entries(HOST_IPC_FAMILIES)
    .find(([, entries]) => entries.some(entry => entry.channel === PROVIDER_GROUP_COMMAND_CHANNEL))?.[0];
  const scope = createHostReplyScopes(testAssemblyContext())(PROVIDER_GROUP_COMMAND_CHANNEL);
  if (family === undefined) {
    assert.equal(scope, undefined, 'not served by the production Host yet, so nothing claims it');
    return;
  }
  assert.equal(PROVIDER_GROUP_REPLY_SCOPE.family, family, 'the claim names the family the channel joined');
  assert.ok(scope, `${PROVIDER_GROUP_COMMAND_CHANNEL} joined ${family}: register PROVIDER_GROUP_REPLY_SCOPE with it`);
  const claims = [...HOST_INLINE_REPLY_SCOPES, ...HOST_FAMILY_ASSEMBLY]
    .filter(claim => claim.replyChannels?.includes(PROVIDER_GROUP_COMMAND_CHANNEL));
  assert.deepEqual(claims.map(claim => claim.replyScope), [PROVIDER_GROUP_REPLY_SCOPE.replyScope], 'the provider group claim itself');
});
