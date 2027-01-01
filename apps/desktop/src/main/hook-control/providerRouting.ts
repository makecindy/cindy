import type { HookProvider, TaskDispatchPayload } from '@cindy/slack-hook-protocol';
import { groupLaneOf } from './groupWindow.js';

export function providerForExternalKey(externalKey: string): HookProvider | null {
  if (externalKey.startsWith('telegram:')) return 'telegram';
  if (externalKey.startsWith('x:')) return 'x';
  if (externalKey.startsWith('feishu:')) return 'feishu';
  if (externalKey.startsWith('discord:')) return 'discord';
  if (externalKey.startsWith('wecom:')) return 'wecom';
  if (externalKey.startsWith('dingtalk:')) return 'dingtalk';
  if (externalKey.startsWith('taptap:')) return 'taptap';
  if (
    externalKey.startsWith('slack:') ||
    externalKey.startsWith('team-slack:') ||
    /^[A-Z][A-Z0-9]*:[A-Z][A-Z0-9]*:\d+(?:\.\d+)?$/.test(externalKey) ||
    /^dm:(?:[A-Z][A-Z0-9]*:){1,2}g\d+$/.test(externalKey)
  ) return 'slack';
  return null;
}

export function feishuLaneIdentityOf(externalKey: string): { appId: string; openId: string; chatId: string | null } | null {
  const parts = externalKey.split(':');
  if (parts[0] !== 'feishu' || !/^g\d+$/.test(parts[parts.length - 1] ?? '')) return null;
  const fields = parts.slice(2, -1);
  const expected = parts[1] === 'dm' ? 2 : parts[1] === 'topic' ? 4 : 0;
  if (expected === 0 || fields.length !== expected || fields.some((field) => field.length === 0)) {
    return null;
  }
  return { appId: fields[0]!, openId: fields[expected - 1]!, chatId: expected === 4 ? fields[1]! : null };
}

export function discordLaneIdentityOf(externalKey: string): { appId: string; userId: string } | null {
  const parts = externalKey.split(':');
  if (parts[0] !== 'discord' || !/^g\d+$/.test(parts[parts.length - 1] ?? '')) return null;
  const fields = parts.slice(2, -1);
  const expected = parts[1] === 'dm' ? 2 : parts[1] === 'ch' ? 3 : 0;
  if (expected === 0 || fields.length !== expected || fields.some((field) => !/^\d+$/.test(field))) {
    return null;
  }
  return { appId: fields[0]!, userId: fields[expected - 1]! };
}

export function wecomLaneIdentityOf(externalKey: string): { botId: string; userId: string } | null {
  const parts = externalKey.split(':');
  if (parts[0] !== 'wecom' || !/^g\d+$/.test(parts[parts.length - 1] ?? '')) return null;
  const fields = parts.slice(2, -1);
  const expected = parts[1] === 'dm' ? 2 : parts[1] === 'grp' ? 3 : 0;
  if (expected === 0 || fields.length !== expected || fields.some((field) => !/^\S+$/.test(field))) {
    return null;
  }
  return { botId: fields[0]!, userId: fields[expected - 1]! };
}

export function dingtalkLaneIdentityOf(externalKey: string): { scopeId: string; staffId: string } | null {
  const parts = externalKey.split(':');
  if (parts[0] !== 'dingtalk' || !/^g\d+$/.test(parts[parts.length - 1] ?? '')) return null;
  const raw = parts.slice(2, -1);
  const official = raw[0] === 'official';
  if (official && !/^\S+$/.test(raw[1] ?? '')) return null;
  const fields = official ? [`official:${raw[1]}`, ...raw.slice(2)] : raw;
  const expected = parts[1] === 'dm' ? 2 : parts[1] === 'grp' ? 3 : 0;
  if (expected === 0 || fields.length !== expected || fields.some((field) => !/^\S+$/.test(field))) {
    return null;
  }
  return { scopeId: fields[0]!, staffId: fields[expected - 1]! };
}

export function taptapLaneIdentityOf(externalKey: string): { botId: string; userId: string } | null {
  const match = /^taptap:thr:(\d+):(\d+):[0-9a-f]{32}:g\d+$/.exec(externalKey);
  return match ? { botId: match[1]!, userId: match[2]! } : null;
}

export function providerForTaskDispatch(
  payload: Pick<TaskDispatchPayload, 'externalKey' | 'source'>,
): HookProvider | null {
  const provider = providerForExternalKey(payload.externalKey);
  const source = payload.source?.im;
  if (source === undefined) return provider === 'slack' ? provider : null;
  return source === provider ? provider : null;
}

export interface OfficialBindingSummary {
  state: string;
  principalId: string | null;
  principalName: string | null;
  scopeId?: string | null;
}

export interface OfficialBindingsSnapshot {
  telegram?: { binding?: OfficialBindingSummary | null };
  feishu?: {
    binding?: OfficialBindingSummary | null;
    bindings?: ReadonlyArray<OfficialBindingSummary>;
  };
}

export function resolveOfficialOwnerDisplayName(
  snapshot: OfficialBindingsSnapshot | null | undefined,
  externalKey: string,
): string | null {
  if (!snapshot) return null;
  const provider = providerForExternalKey(externalKey);
  if (provider === 'telegram') {
    const binding = snapshot.telegram?.binding;
    if (binding?.state !== 'confirmed' || !binding.principalName) return null;
    const lane = groupLaneOf(externalKey);
    if (lane && binding.principalId !== lane.principalId) return null;
    return binding.principalName;
  }
  if (provider === 'feishu') {
    const lane = feishuLaneIdentityOf(externalKey);
    if (!lane) return null;
    const candidates =
      snapshot.feishu?.bindings && snapshot.feishu.bindings.length > 0
        ? snapshot.feishu.bindings
        : snapshot.feishu?.binding
          ? [snapshot.feishu.binding]
          : [];
    const matched = candidates.find(
      (row) =>
        row.state === 'confirmed' &&
        row.scopeId === lane.appId &&
        row.principalId === lane.openId,
    );
    return matched?.principalName ?? null;
  }
  return null;
}
