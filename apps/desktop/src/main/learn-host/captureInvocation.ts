import { promises as fs } from 'node:fs';

import type { EngineKind, ListAgentSkillsResult } from '@cindy/maker-core';

import { visibleMessageTextForConversationSearch } from '../localDb/conversationSearch.pure.js';
import {
  activeCindyBuiltInAgentSkills,
  type BuiltInSkillDescriptor,
} from '../maker-host/built-in-skills.js';
import { parseDirectLearnInvocation, type CindyLearnInvocationGrant } from './invocationGrant.js';

interface LearnInvocationSession {
  id: string;
  instanceId: string;
  /** 'acp' = plugin engine: its Skill list is the one its `/<skill>` messages expand from. */
  agentKind: EngineKind;
  workDir: string;
  remoteHostId: string | null;
  getStatus?(): 'active' | 'aborting' | 'closed' | 'error';
}

/** A live session of any engine. */
type AnyEngineLearnSession = LearnInvocationSession;

interface LearnInvocationCaptureDeps {
  // Compared by identity only.
  getSession(id: string): AnyEngineLearnSession | null | undefined;
  builtInSkillDescriptors(): readonly BuiltInSkillDescriptor[];
  isSkillEnabled(source: string): boolean;
  canGrantUnqualifiedClaudeInvocation(id: string): Promise<boolean>;
  listSkills(session: LearnInvocationSession): Promise<ListAgentSkillsResult>;
}

/** Ignore discovery errors scoped solely to unrelated Skill files; fail closed on unscoped, directory, or learn-named errors. */
function isBlockingSkillDiscoveryError(error: { path?: string }): boolean {
  const rawPath = error.path?.trim();
  if (!rawPath) return true;
  const segments = rawPath.split(/[\\/]+/).filter(Boolean);
  const fileName = segments.at(-1)?.toLowerCase();
  if (fileName !== 'skill.md') return true;
  const parentDir = segments.at(-2)?.toLowerCase();
  return !parentDir
    || parentDir === 'learn'
    || parentDir === 'cindy:learn'
    || parentDir === 'cindy-cindy%3alearn';
}

/** Capture the trusted Skill file for this exact persisted and dispatched user turn. */
export function createCindyLearnInvocationCapture(deps: LearnInvocationCaptureDeps) {
  return async (
    session: AnyEngineLearnSession,
    persistedContent: unknown,
    dispatchedText: string,
  ): Promise<CindyLearnInvocationGrant | null> => {
    // Plugin engines (docs/plans/acp-plugin-bridge.md, 2026-11-25) read the same Skill list their
    // `/<skill>` messages are expanded from (AcpAgent.listAgentSkills), so the attested file is checked alike.
    const invocationText = visibleMessageTextForConversationSearch(
      'user',
      typeof persistedContent === 'string' ? persistedContent : JSON.stringify(persistedContent),
    );
    const persistedInvocation = parseDirectLearnInvocation(invocationText);
    const dispatchedInvocation = parseDirectLearnInvocation(dispatchedText);
    if (
      !persistedInvocation
      || !dispatchedInvocation
      || JSON.stringify(persistedInvocation) !== JSON.stringify(dispatchedInvocation)
    ) return null;
    if (
      session.remoteHostId
      || deps.getSession(session.id) !== session
      || (session.getStatus && session.getStatus() !== 'active')
    ) return null;

    if (session.agentKind === 'claude-code'
      && !/^\/cindy:learn(?:\s|$)/i.test(dispatchedText.trim())
      && !await deps.canGrantUnqualifiedClaudeInvocation(session.id)) return null;

    const descriptors = deps.builtInSkillDescriptors();
    const learnDescriptor = descriptors.find((descriptor) => descriptor.name === 'learn');
    if (!learnDescriptor || !deps.isSkillEnabled(learnDescriptor.absolutePath)) return null;

    const result = await deps.listSkills(session);
    if (result.errors?.some(isBlockingSkillDiscoveryError) || deps.getSession(session.id) !== session) return null;
    // The explicit Cindy alias still selects the attested built-in file;
    // Pi exposes that file under its native skill:learn runtime command.
    const namespacedRuntimeName = session.agentKind === 'pi' ? 'skill:learn' : 'cindy:learn';
    // A plugin engine expands `/cindy:learn` by dropping the `cindy:` prefix and reading the attested
    // built-in file; its Skill list carries no runtime command names, so the prefixed form selects the
    // built-in entry itself (still checked below to be Cindy's own file).
    const prefixedSelectsBuiltIn = (skill: { builtIn?: boolean; runtimeCommandName?: string }) =>
      skill.builtIn === true && (session.agentKind === 'acp' || skill.runtimeCommandName === namespacedRuntimeName);
    const learnCandidates = activeCindyBuiltInAgentSkills(
      result.skills,
      descriptors,
      deps.isSkillEnabled,
    ).filter((skill) => skill.enabled !== false
      && (skill.name.toLowerCase() === 'learn' || skill.runtimeCommandName === 'cindy:learn')
      && (!/^\/cindy:learn(?:\s|$)/i.test(dispatchedText.trim()) || prefixedSelectsBuiltIn(skill)));
    if (
      learnCandidates.length === 0
      || (session.agentKind !== 'codex' && learnCandidates.length !== 1)
      || learnCandidates.some((skill) => skill.builtIn !== true || !skill.path)
    ) return null;

    const resolvedPaths = await Promise.all(
      learnCandidates.map((skill) => fs.realpath(skill.path!)),
    );
    const canonicalPaths = new Set(
      resolvedPaths.map((resolved) => (process.platform === 'win32' ? resolved.toLowerCase() : resolved)),
    );
    if (canonicalPaths.size !== 1) return null;
    const resolvedSkillPath = resolvedPaths[0]!;
    if (deps.getSession(session.id) !== session) return null;
    return {
      version: 1,
      sessionInstanceId: session.instanceId,
      resolvedSkillPath,
    };
  };
}
