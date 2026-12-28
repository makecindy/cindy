import fs from 'node:fs/promises';
import path from 'node:path';
import type { Maker } from '@cindy/maker-core';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import type {
  LocalAgentConfirmation,
  LocalAgentConfirmationAnswer,
} from '../../shared/localAgent.js';
import { createLocalAgentServer, LocalAgentError, type LocalAgentServerDeps } from './server.js';
import { localAgentModels, type LocalAgentModel } from './catalog.js';
import { openLocalAgentRuntime } from './runtime.js';
import type { LocalAgentRouteResolver } from './groupRoute.js';
import type { LocalAgentLoadTracker } from './load.js';
import type { LocalAgentVisibleSessionHost } from './visibleSessions.js';

export type LocalAgentPrompt = Omit<LocalAgentConfirmation, 'requestId'>;
export interface LocalAgentEnvironment extends Omit<LocalAgentServerDeps, 'models' | 'approve' | 'open'> {
  maker: Pick<Maker, 'listAvailableAgents' | 'startLocalAgentSession' | 'recyclePiRuntimeIfResourcesDrifted'>;
  revision(): number;
  t(key: string): string;
  providers(): Promise<Parameters<typeof localAgentModels>[0]>;
  remoteModels(current: () => boolean, local: LocalAgentModel[]): Promise<LocalAgentModel[]>;
  routing(check: () => void): Promise<{ resolve: LocalAgentRouteResolver; track: LocalAgentLoadTracker }>;
  visible?(check: () => void): LocalAgentVisibleSessionHost;
  confirm(
    copy: LocalAgentPrompt,
    signal: AbortSignal,
    register: (current: () => boolean) => void,
  ): Promise<LocalAgentConfirmationAnswer>;
}

type Server = Awaited<ReturnType<typeof createLocalAgentServer>>;

export async function startLocalAgentService(env: LocalAgentEnvironment, signal: AbortSignal) {
  const { directory, maker, t } = env;
  const discovery = env.discoveryDirectory ?? directory;
  const scope = env.scope();
  const valid = () => !!scope && !signal.aborted && env.scope() === scope;
  const check = () => {
    if (!valid()) throw new LocalAgentError('UNAUTHORIZED', '本机应用授权范围已更改。');
  };
  check();
  await fs.mkdir(discovery, { recursive: true, mode: 0o700 });
  const started = Promise.withResolvers<Server>();
  const released = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const lifetime = withCrossProcessLock(
    path.join(discovery, 'host.lock'),
    { label: 'local-agent-host', waitMs: 5_000 },
    async status => {
      if (!status.held) throw new LocalAgentError('HOST_IN_USE', '此 profile 的本机应用连接由另一个 Cindy 实例管理。');
      check();
      const server = await createLocalAgentServer({
        directory, discoveryDirectory: discovery, scope: env.scope, version: env.version, assertStartup: check,
        instanceInfo: env.instanceInfo, revision: () => env.revision(), changed: env.changed, warn: env.warn, message: env.message,
        async models() {
          check();
          const providers = await env.providers();
          check();
          const local = localAgentModels(providers, maker.listAvailableAgents());
          const remote = await env.remoteModels(valid, local);
          check();
          return [...local, ...remote].map((model, index) => ({ ...model, isDefault: index === 0 }));
        },
        async approve(request, client, register) {
          const revision = env.revision();
          const active = () => valid() && !request.aborted && revision === env.revision();
          if (!active()) return false;
          const answer = await env.confirm(
            {
              title: t('localAgent.connectTitle'),
              message: t('localAgent.connectMessage').replaceAll('{{app}}', () => client.name),
              detail: `${t('localAgent.connectDetail')}\n\n${t('localAgent.clientIdentity')
                .replaceAll('{{id}}', () => client.id)
                .replaceAll('{{version}}', () => client.version ?? '—')}`,
              confirmText: t('localAgent.allowAlways'),
              tertiaryText: t('localAgent.allowOnce'),
              cancelText: t('localAgent.deny'),
            },
            AbortSignal.any([request, signal]),
            current => register?.(() => active() && current()),
          );
          if (!active()) return false;
          if (typeof answer === 'boolean') return answer;
          if (answer.decision === 'deny') return false;
          return {
            mode: answer.decision,
            createVisibleSessions: true,
          };
        },
        async open(input, bridge) {
          check();
          const revision = env.revision();
          const assertRun = () => {
            check();
            bridge.assertRun();
            if (env.revision() !== revision) throw new LocalAgentError('UNAUTHORIZED', '本机应用授权范围已更改。');
          };
          assertRun();
          const { resolve, track } = await env.routing(assertRun);
          assertRun();
          const visible = input.visibleSession ? env.visible?.(assertRun) : undefined;
          return openLocalAgentRuntime(maker, directory, input, bridge, env.message, resolve, track, visible, assertRun);
        },
      });
      try {
        check();
        started.resolve({ ...server, close() { released.resolve(); return closed.promise; } });
        await released.promise;
      } catch (error) {
        started.reject(error);
      }
      try {
        await server.close();
      } catch (error) {
        closed.reject(error);
        await new Promise<never>(() => {});
      }
    }, signal,
  );
  void closed.promise.catch(() => {});
  void lifetime.then(() => closed.resolve(), error => { started.reject(error); closed.reject(error); });
  return started.promise;
}
