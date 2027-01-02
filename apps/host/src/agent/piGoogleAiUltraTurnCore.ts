import { createSessionUnavailableError, type AgentDeps, type Maker, type Session } from '@cindy/maker-core';
import { describeModelRouteRejection } from '../../../desktop/src/main/maker-host/model-route-guard.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../../desktop/src/shared/piGoogleAiUltra.js';

export const HOST_PI_GOOGLE_AI_ULTRA_TURN_NOTES = {
  role: 'Pi 启动后把登录留在自己的进程里，退出或换登录都收不回来。这里记下每个任务启动时用的登录，每轮发送前核对：没有登录就拒绝，换了登录就让任务用新登录重新启动。',
} as const;

type ResolveProviders = NonNullable<AgentDeps['resolvePiNativeProviders']>;
type TurnCheck = (session: Session) => Promise<void>;

export function createPiGoogleAiUltraTurns(ports: {
  authFile(): string | undefined;
  providerOf(sessionId: string): string | null | undefined;
}) {
  const startedWith = new Map<string, string>();

  function recordStarts(resolve: ResolveProviders): ResolveProviders {
    return async (ctx) => {
      const result = await resolve(ctx);
      if (ctx.sessionId && (ctx.purpose === undefined || ctx.purpose === 'startup')) {
        const file = result?.providers.find(provider => provider.id === PI_GOOGLE_AI_ULTRA_PROVIDER)?.nativeAuth?.file;
        if (file) startedWith.set(ctx.sessionId, file);
        else startedWith.delete(ctx.sessionId);
      }
      return result;
    };
  }

  function guard(check: TurnCheck, maker: () => Pick<Maker, 'closeSessionIfCurrent'>): TurnCheck {
    return async (session) => {
      await check(session);
      if (session.agentKind !== 'pi' || session.agentDeviceId || session.remoteHostId ||
          ports.providerOf(session.id) !== PI_GOOGLE_AI_ULTRA_PROVIDER) return;
      const file = ports.authFile();
      if (!file) {
        throwIpcError('MODEL_SELECTION_UNAVAILABLE',
          describeModelRouteRejection('explicit-source-unavailable', session.model ?? '', PI_GOOGLE_AI_ULTRA_PROVIDER));
      }
      if (startedWith.get(session.id) === file) return;
      await maker().closeSessionIfCurrent(session, 'runtime-refresh', { afterCurrentTurn: true });
      throw createSessionUnavailableError('SESSION_CLOSING', `Session ${session.id} is restarting with the current Google AI Ultra sign-in`);
    };
  }

  return { recordStarts, guard };
}
