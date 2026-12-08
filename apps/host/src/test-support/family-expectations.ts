import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import type { HostFamilyAssembly, HostReplyScopeClaim } from '../assembly/context.ts';
import { HOST_FAMILY_ASSEMBLY, HOST_INLINE_REPLY_SCOPES } from '../assembly/manifest.ts';

type NativeOwnerPush = string | { readonly channel: string; readonly stampedOnly: true };

export interface FamilyExpectation {
  readonly replyChannels?: readonly string[];
  readonly nativeOwnerPush?: readonly NativeOwnerPush[];
}

export interface FamilyExpectationSources {
  readonly families: Readonly<Record<string, readonly { readonly channel: string }[]>>;
  readonly manifest: readonly HostFamilyAssembly[];
  readonly inline: readonly HostReplyScopeClaim[];
}

const PRODUCTION: FamilyExpectationSources = { families: HOST_IPC_FAMILIES, manifest: HOST_FAMILY_ASSEMBLY, inline: HOST_INLINE_REPLY_SCOPES };
const pushChannel = (claim: NativeOwnerPush) => typeof claim === 'string' ? claim : claim.channel;

export function readFamilyExpectationFiles(dir = new URL('../assembly/expectations/', import.meta.url)): Map<string, FamilyExpectation> {
  return new Map(fs.readdirSync(dir).sort().map(name => [name, JSON.parse(fs.readFileSync(new URL(name, dir), 'utf8'))]));
}

export function familyExpectationProblems(files: ReadonlyMap<string, FamilyExpectation>, sources = PRODUCTION): string[] {
  const problems: string[] = [];
  const known = new Set([...Object.keys(sources.families), ...[...sources.manifest, ...sources.inline].map(entry => entry.family)]);
  const byFamily = new Map<string, FamilyExpectation>();
  for (const [name, expectation] of files) {
    const family = name.replace(/\.json$/, '');
    if (!name.endsWith('.json') || !known.has(family)) problems.push(`unexpected expectation file ${name}`);
    else if (typeof expectation === 'object' && expectation !== null && !Array.isArray(expectation)) byFamily.set(family, expectation);
    else {
      problems.push(`${name} must hold a JSON object`);
      byFamily.set(family, {});
    }
  }
  for (const family of [...known].sort()) if (!byFamily.has(family)) problems.push(`missing expectation file ${family}.json`);
  const expected = { reply: new Map<string, string>(), push: new Map<string, string>() };
  for (const [family, { replyChannels = [], nativeOwnerPush = [], ...rest }] of byFamily) {
    if (Object.keys(rest).length) problems.push(`${family}.json has unknown keys: ${Object.keys(rest).join(', ')}`);
    if (replyChannels.join('\n') !== [...new Set(replyChannels)].sort().join('\n')) problems.push(`${family}.json replyChannels are not sorted and unique`);
    for (const [kind, channels] of [['reply', replyChannels], ['push', nativeOwnerPush.map(pushChannel)]] as const) {
      for (const channel of channels) {
        const holder = expected[kind].get(channel);
        if (holder !== undefined && holder !== family) problems.push(`${channel} is expected by two families (${holder}, ${family})`);
        else expected[kind].set(channel, family);
      }
    }
    for (const channel of replyChannels) {
      if (!sources.families[family]?.some(entry => entry.channel === channel)) problems.push(`${family}.json expects ${channel}, which is not its channel`);
    }
  }
  const claimed = new Map<string, string>();
  for (const { family, replyChannels } of [...sources.manifest, ...sources.inline]) {
    for (const channel of replyChannels ?? []) {
      if (claimed.has(channel)) problems.push(`${channel} is claimed by two families (${claimed.get(channel)}, ${family})`);
      claimed.set(channel, family);
    }
  }
  for (const [channel, family] of claimed) {
    if (expected.reply.get(channel) !== family) problems.push(`${family} claims a reply scope for ${channel}, but ${family}.json does not expect it`);
  }
  for (const [channel, family] of expected.reply) {
    if (!claimed.has(channel)) problems.push(`${family}.json expects a reply scope for ${channel}, but no family claims it`);
  }
  for (const family of known) {
    const declared = sources.manifest.find(entry => entry.family === family)?.nativeOwnerPushChannels ?? [];
    if (!isDeepStrictEqual([...declared], [...byFamily.get(family)?.nativeOwnerPush ?? []])) {
      problems.push(`${family} native-owner push channels differ from ${family}.json`);
    }
  }
  return problems;
}

export function expectedReplyChannels(files: ReadonlyMap<string, FamilyExpectation>): Set<string> {
  return new Set([...files.values()].flatMap(expectation => expectation.replyChannels ?? []));
}

export function expectedNativeOwnerPush(files: ReadonlyMap<string, FamilyExpectation>): Map<string, boolean> {
  return new Map([...files.values()].flatMap(expectation => expectation.nativeOwnerPush ?? [])
    .map(claim => [pushChannel(claim), typeof claim !== 'string'] as const));
}
