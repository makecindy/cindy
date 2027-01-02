import { getGhostSelfUpdateRepository } from '@cindy/plugin-protocol';
import type { GhostSelfUpdateResult, InstalledGhost } from '../../shared/ghost.js';
import type { GithubPluginRelease, GithubPluginReleaseCheck } from '../../shared/githubPluginRelease.js';
import { LOCAL_PLUGIN_NAMESPACE } from '../../shared/pluginIdentity.js';

export const PLUGIN_SELF_UPDATE_INTERVAL_MS = 60_000;

export function pluginSelfUpdateTarget(ghost: InstalledGhost | null | undefined) {
  const repository = ghost && getGhostSelfUpdateRepository(ghost.manifest);
  if (!repository || !ghost.enabled || ghost.approval.state !== 'approved' ||
      ghost.namespace !== LOCAL_PLUGIN_NAMESPACE || ghost.namespaceState !== 'confirmed') return null;
  return { ghost, repository, version: ghost.manifest.version };
}

export interface PluginSelfUpdatePorts<Target extends { version: string }, Access> {
  target(id: string): Target | null;
  isBusy(id: string): boolean;
  check(target: Target): Promise<{ check: GithubPluginReleaseCheck; access: Access }>;
  install(target: Target, release: GithubPluginRelease, access: Access, ready: () => Promise<void>): Promise<boolean>;
  needsConsent(error: unknown): boolean;
  detach(work: () => void): void;
  failed(id: string, error: unknown): void;
  now(): number;
}

export type PluginSelfUpdate = (id: string, isCurrent: () => boolean) => Promise<GhostSelfUpdateResult>;

const refused = (errorCode: Extract<GhostSelfUpdateResult, { ok: false }>['errorCode'], version?: string): GhostSelfUpdateResult =>
  ({ ok: false, errorCode, ...(version === undefined ? {} : { version }) });

export function createPluginSelfUpdate<Target extends { version: string }, Access>(
  ports: PluginSelfUpdatePorts<Target, Access>,
): PluginSelfUpdate {
  const running = new Set<string>();
  const checkedAt = new Map<string, number>();

  function start(id: string, target: Target, release: GithubPluginRelease, access: Access): Promise<GhostSelfUpdateResult> {
    const reply = Promise.withResolvers<GhostSelfUpdateResult>();
    const refuseWhenBusy = () => {
      if (!ports.isBusy(id)) return;
      reply.resolve(refused('PLUGIN_BUSY', release.version));
      throw new Error('A tool call started before the update could stop the plugin');
    };
    const ready = async () => {
      refuseWhenBusy();
      reply.resolve({ ok: true, status: 'updating', version: release.version });
      await new Promise<void>(resolve => { setImmediate(resolve); });
      refuseWhenBusy();
    };
    ports.detach(() => {
      void ports.install(target, release, access, ready).then(
        installed => { if (!installed) reply.resolve(refused('RELEASE_UNAVAILABLE', release.version)); },
        (error: unknown) => {
          if (ports.needsConsent(error)) {
            reply.resolve(refused('CONSENT_REQUIRED', release.version));
            return;
          }
          ports.failed(id, error);
          reply.resolve(refused('UPDATE_FAILED', release.version));
        },
      ).finally(() => { running.delete(id); });
    });
    return reply.promise;
  }

  return async (id, isCurrent) => {
    const target = ports.target(id);
    if (!target || !isCurrent()) return refused('PERMISSION_DENIED');
    if (running.has(id)) return refused('UPDATE_IN_PROGRESS');
    if (ports.isBusy(id)) return refused('PLUGIN_BUSY');
    const now = ports.now();
    if (now - (checkedAt.get(id) ?? -Infinity) < PLUGIN_SELF_UPDATE_INTERVAL_MS) return refused('RATE_LIMITED');
    checkedAt.set(id, now);
    running.add(id);
    let started = false;
    try {
      const { check, access } = await ports.check(target);
      if (!isCurrent()) return refused('PERMISSION_DENIED');
      if (check.status === 'current') return { ok: true, status: 'current', version: target.version };
      if (check.status !== 'available') return refused('RELEASE_UNAVAILABLE');
      if (ports.isBusy(id)) return refused('PLUGIN_BUSY', check.release.version);
      started = true;
      return await start(id, target, check.release, access);
    } catch (error) {
      ports.failed(id, error);
      return refused('UPDATE_FAILED');
    } finally {
      if (!started) running.delete(id);
    }
  };
}
