import type { AgentKind, Maker } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import { hasBuiltinAgentKind } from '../maker-host/engineKind.js';
import type { executePreRunHook } from '../scheduler-host/pre-run-hook.js';
import { installHookScript, HookScriptUtilityModelError, remapMissingPluginSkillProjection, type HookScriptGeneratorDeps, type PluginSkillProjectionRemapTarget } from '../scheduler-host/hook-script-generator.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import {
  resolveBoundSessionGenerationRoute,
  shouldResolveBoundSessionGenerationRoute,
} from './scheduleGenerationRoute.js';

export function createSchedulePreRunCommands<Event>(ports: {
  getMaker(): Maker | null | undefined;
  resolveSessionWorkDir(id: string): Promise<string | undefined>;
  getSessionProvider(id: string): string | null | undefined;
  listProviders(event: Event): Promise<ProviderView[]>;
  fallbackDir(): string;
  logger: HookScriptGeneratorDeps['logger'];
  pluginSkillProjection(): PluginSkillProjectionRemapTarget | undefined;
  executePreRunHook: typeof executePreRunHook;
  requestText?: HookScriptGeneratorDeps['requestText'];
}, assertCurrent?: () => void) {
  const resolveHookWorkingDir = async (body: Record<string, unknown>): Promise<string | undefined> => {
    const explicit =
      typeof body.workingDir === 'string' && body.workingDir.trim() ? body.workingDir : undefined;
    if (explicit) return explicit;
    const targetSessionId =
      typeof body.targetSessionId === 'string' && body.targetSessionId.trim()
        ? body.targetSessionId.trim()
        : undefined;
    if (!targetSessionId) return undefined;
    try {
      return await ports.resolveSessionWorkDir(targetSessionId);
    } catch {
      return undefined;
    }
  };

  async function generate(event: Event, payload: unknown) {
    const body = requireObject(payload, 'payload');
    const description = requireString(body.description, 'description');
    const unsupportedRemoteGeneration = (providerId: unknown, model: unknown, agentKind: unknown) => ({
      ok: false as const, reason: 'no_candidate' as const,
      attempts: [{ providerId: typeof providerId === 'string' ? providerId : '',
        model: typeof model === 'string' ? model : '',
        transport: agentKind === 'codex' ? 'codex-responses' as const : 'litellm-chat-completions' as const,
        status: 'skipped' as const, reason: 'unsupported_transport' as const }],
    });
    if (body.modelAgentDeviceId) return unsupportedRemoteGeneration(body.providerId, body.model, body.agentKind);
    const maker = ports.getMaker();
    if (!maker) throwIpcError('INTERNAL', 'maker not ready for hook script generation');
    const workingDir = await resolveHookWorkingDir(body);
    assertCurrent?.();
    const requestedAgentKind: AgentKind | undefined = body.agentKind === 'codex'
      || body.agentKind === 'claude-code'
      || body.agentKind === 'pi'
      ? body.agentKind
      : undefined;
    const targetSessionId = typeof body.targetSessionId === 'string' && body.targetSessionId.trim()
      ? body.targetSessionId.trim()
      : undefined;
    let providerId = typeof body.providerId === 'string' ? body.providerId : undefined;
    let agentKind: AgentKind | undefined = requestedAgentKind;
    let model = typeof body.model === 'string' ? body.model : undefined;
    if (targetSessionId && shouldResolveBoundSessionGenerationRoute({
      targetSessionId,
      resolveBoundSessionRoute: body.resolveBoundSessionRoute === true,
    })) {
      const explicitLocal = body.modelAgentDeviceId === '';
      const session = explicitLocal
        ? requestedAgentKind ? { agentKind: requestedAgentKind, model: model ?? '', agentDeviceId: null } : null
        : await maker.getSessionMeta(targetSessionId).catch(() => null);
      if (session?.agentDeviceId) return unsupportedRemoteGeneration(providerId, model ?? session.model, session.agentKind);
      if (session && !hasBuiltinAgentKind(session)) return { ok: false as const, reason: 'no_candidate' as const, attempts: [] };
      const providers = await ports.listProviders(event);
      const route = resolveBoundSessionGenerationRoute({
        session,
        sessionProviderId: explicitLocal ? undefined : ports.getSessionProvider(targetSessionId),
        requestedProviderId: providerId,
        requestedModel: model,
        providers,
      });
      if (!route) {
        return {
          ok: false as const,
          reason: 'no_candidate' as const,
          attempts: [{
            providerId: explicitLocal ? providerId ?? '' : ports.getSessionProvider(targetSessionId) ?? targetSessionId,
            model: session?.model?.trim() ?? '',
            transport: session?.agentKind === 'codex' ? 'codex-responses' as const : 'litellm-chat-completions' as const,
            status: 'skipped' as const,
            reason: 'model_unavailable' as const,
          }],
        };
      }
      providerId = route.providerId;
      agentKind = route.agentKind;
      model = route.model;
    }
    try {
      const installed = await installHookScript(
        {
          maker,
          fallbackDir: ports.fallbackDir(),
          logger: ports.logger,
          assertCurrent,
          requestText: ports.requestText,
        },
        {
          description,
          scheduleName: typeof body.scheduleName === 'string' ? body.scheduleName : undefined,
          workingDir,
          currentCommand: typeof body.currentCommand === 'string' ? body.currentCommand : undefined,
          providerId,
          agentKind,
          model,
        },
      );
      return { ok: true as const, ...installed };
    } catch (err) {
      assertCurrent?.();
      if (err instanceof Error && 'code' in err && err.code === 'HOOK_NODE_REQUIRED') {
        throwIpcError('INTERNAL', 'HOOK_NODE_REQUIRED');
      }
      if (err instanceof HookScriptUtilityModelError) return err.failure;
      throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
    }
  }

  async function test(payload: unknown) {
    const body = requireObject(payload, 'payload');
    const command = requireString(body.command, 'command');
    const timeoutMs =
      typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
        ? body.timeoutMs
        : undefined;
    const workingDir = await resolveHookWorkingDir(body);
    assertCurrent?.();
    const effectiveCommand = remapMissingPluginSkillProjection(
      command,
      ports.pluginSkillProjection(),
    );
    return ports.executePreRunHook({
      command: effectiveCommand,
      assertCurrent,
      timeoutMs,
      cwd: workingDir,
      stdinPayload: {
        event: 'schedule-pre-run',
        scheduleId: 'test',
        scheduleName: typeof body.scheduleName === 'string' ? body.scheduleName : 'test',
        runId: 'test',
        firedAt: Date.now(),
        workingDir,
      },
    });
  }

  return { generate, test };
}
