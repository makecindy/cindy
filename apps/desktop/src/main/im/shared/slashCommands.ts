import { listImProviders, readImRuntimePorts } from './runtimePorts.js';
import { imText } from './imText';
import { getSessionProvider } from '../../maker-host/session-provider-store';
import {
  buildProviderSections,
  connectedProvidersForAgent,
  getModel,
  isModelVisible,
  type ProviderSection,
  type SectionModel,
} from '@cindy/model-providers';
import { readImPluginEngine } from './pluginEngineCatalog';
import type { PluginEngineView } from '../../../shared/pluginEngines';
import { createLogger } from '../../logger';

import { resetImSessionToChannelDefaults } from './channelDefaultRouteSync';
import type { ImSessionRepo } from './sessionRepo';
import type { ImCardBuilders } from './cardBuilders';
import type { ImTurnRunner } from './turnRunner';
import {
  listProjectsForControl,
  listRecentSessionsForPicker,
  readSessionTitle,
} from './controlProjects';
import { startThreadControlFlow } from './controlFlow';
import { enterControl, enterDirectPicker } from './controlState';
import { bindingStore, executeDetach } from '../binding';
import type { IdentityKey, InteractiveCardSpec } from '@cindy/im';
import type { ImChannelAdapter } from './types';
import {
  permissionModeCommandContext,
  renderTextPermissionModePicker,
  renderTextPermissionModeResult,
  resolvePermissionMode,
} from './permissionModeControl';
import {
  companionManagedCommandFallback,
  isBotCommandAvailableOnChannel,
  isCompanionManagedCommand,
  tokenizeBotCommand,
} from './botCommands';

const LOCAL_TASK_ACCESS_COMMANDS: ReadonlySet<string> = new Set(['/ctr', '/exctr', '/session', '/project']);

export function looksLikeSlashCommand(text: string): boolean {
  return text.startsWith('/');
}

export interface SlashCtx {
  scopeKey?: string;
  directChat?: { chatId: string; generation: number };
  botContextId: string;
  userId: string;
  consumePendingOpener?: {
    withMarkdown(userId: string, markdown: string): Promise<boolean>;
    withCard(userId: string, spec: InteractiveCardSpec): Promise<boolean>;
  };
}

export interface ImSlashHandlers {
  handleSlashCommand(text: string, ctx: SlashCtx): Promise<boolean>;
}

export function createSlashHandlers(
  adapter: ImChannelAdapter,
  repo: ImSessionRepo,
  cards: ImCardBuilders,
  turnRunner: ImTurnRunner,
): ImSlashHandlers {
  const { im, output, ui, channel, threadScoped } = adapter;
  const richIm = output.kind === 'rich-card' ? output.im : null;
  const log = createLogger(`im:${channel}:slash`);
  const threadUi = ui.thread;

  async function safeSendText(ctx: SlashCtx, text: string): Promise<void> {
    try {
      if (ctx.consumePendingOpener && !ctx.scopeKey) {
        try {
          if (await ctx.consumePendingOpener.withMarkdown(ctx.userId, text)) {
            return;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(`consumePendingOpener withMarkdown failed (fallback to normal send): ${msg}`);
        }
      }
      const fallbackOpenerId = ctx.scopeKey ? undefined : richIm?.takeNotedFallbackOpenerId?.(ctx.userId, 'markdown');
      if (ctx.scopeKey) {
        await im.sendMarkdownText(ctx.userId, text, { threadTs: ctx.scopeKey });
      } else if (fallbackOpenerId) {
        await im.sendMarkdownText(ctx.userId, text, { fallbackOpenerId });
      } else {
        await im.sendMarkdownText(ctx.userId, text);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`safeSendText failed (non-fatal): ${msg}`);
    }
  }

  async function safeSendCard(ctx: SlashCtx, spec: InteractiveCardSpec): Promise<string | boolean> {
    try {
      if (ctx.consumePendingOpener && !ctx.scopeKey) {
        try {
          if (await ctx.consumePendingOpener.withCard(ctx.userId, spec)) {
            return true;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(`consumePendingOpener withCard failed (fallback to normal send): ${msg}`);
        }
      }
      if (!richIm) {
        log.warn('safeSendCard failed: channel has no rich-card output');
        return false;
      }
      const fallbackOpenerId = ctx.scopeKey ? undefined : richIm.takeNotedFallbackOpenerId?.(ctx.userId, 'spec');
      const sent = ctx.scopeKey
        ? await richIm.sendInteractiveCard(ctx.userId, spec, { threadTs: ctx.scopeKey })
        : fallbackOpenerId
        ? await richIm.sendInteractiveCard(ctx.userId, spec, { fallbackOpenerId })
        : await richIm.sendInteractiveCard(ctx.userId, spec);
      return sent.messageId || true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`safeSendCard failed (non-fatal): ${msg}`);
      return false;
    }
  }

  function workspaceDisplayName(
    workingDir: string | null | undefined,
    botContextId: string,
    workspaceKind?: 'project' | 'dialogue' | null,
  ): string {
    const dialogueName = ui.cards.project?.dialogueName ?? '—';
    if (workspaceKind === 'dialogue') return dialogueName;
    if (!workingDir) return dialogueName;
    if (workingDir === adapter.sessions.ensureWorkingDir(botContextId)) return dialogueName;
    const segments = workingDir.split(/[\\/]/).filter(Boolean);
    const named = segments.filter((seg, i) => !(i === 0 && /^[A-Za-z]:$/.test(seg)));
    return named.pop() ?? workingDir;
  }

  async function handleSlashCommand(text: string, ctx: SlashCtx): Promise<boolean> {
    const { definition, invocation, args: commandArgs } = tokenizeBotCommand(text);
    const scopeArgs: [] | [string] = ctx.scopeKey ? [ctx.scopeKey] : [];
    const cmd = definition ? `/${definition.command}` : invocation;
    log.info(`slash cmd=${invocation} userId=...${ctx.userId.slice(-8)}`);

    if (
      definition &&
      !isBotCommandAvailableOnChannel(
        definition,
        channel,
        adapter.output.kind !== 'chunked-text',
      )
    ) {
      await safeSendText(
        ctx,
        ui.slash.interactiveCommandUnsupported?.(cmd) ?? ui.slash.unknownCommand(cmd),
      );
      return true;
    }

    if (LOCAL_TASK_ACCESS_COMMANDS.has(cmd) && adapter.blocksLocalTaskAccess?.(ctx.userId)) {
      await safeSendText(ctx, ui.slash.localTaskAccessUnavailable?.(cmd) ?? ui.slash.unknownCommand(cmd));
      return true;
    }
    if (LOCAL_TASK_ACCESS_COMMANDS.has(cmd) && ctx.scopeKey) ctx = { ...ctx, scopeKey: undefined };

    if (isCompanionManagedCommand(cmd) && turnRunner.companionBotIdFor?.(ctx.botContextId)) {
      await safeSendText(ctx, ui.slash.companionManagedCommand ?? companionManagedCommandFallback());
      return true;
    }

    switch (cmd) {
      case '/help': {
        const usageHelp = adapter.replyUsage?.help(ctx.botContextId, ctx.userId);
        await safeSendText(ctx, usageHelp ? `${ui.slash.help}\n\n${usageHelp}` : ui.slash.help);
        return true;
      }

      case '/usage': {
        const response = await adapter.replyUsage?.command(ctx.botContextId, ctx.userId, commandArgs);
        if (response !== null) await safeSendText(ctx, response ?? ui.slash.unknownCommand(cmd));
        return true;
      }

      case '/start': {
        if (ui.slash.start) {
          await safeSendText(ctx, ui.slash.start);
          return true;
        }
        await safeSendText(ctx, ui.slash.unknownCommand(cmd));
        return true;
      }

      case '/stop': {
        let reply: string;
        try {
          const result = await turnRunner.stopActiveTurn({
            botContextId: ctx.botContextId,
            userId: ctx.userId,
            ...(ctx.scopeKey ? { scopeKey: ctx.scopeKey } : {}),
          });
          reply = result.stopped ? ui.agent.stopDone(result.droppedQueued) : ui.agent.stopIdle;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`/stop stopActiveTurn threw: ${msg}`);
          reply = ui.agent.sendInternalError(msg);
        }
        await safeSendText(ctx, reply);
        return true;
      }

      case '/new': {
        if (threadScoped && threadUi) {
          await safeSendText(ctx, threadUi.newDeprecated);
          return true;
        }
        if (
          turnRunner.rotateCompanionLane &&
          !bindingStore.get({ channel, botContextId: ctx.botContextId, userId: ctx.userId, ...(ctx.scopeKey ? { scopeKey: ctx.scopeKey } : {}) })
        ) {
          let companionNew: 'unbound' | 'owner-dm' | 'rotated' | { unavailable: string };
          try {
            companionNew = await turnRunner.rotateCompanionLane(ctx.botContextId, ctx.userId, ...scopeArgs);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.error(`/new companion lane rotation failed: ${msg}`);
            await safeSendText(ctx, ui.agent.sendInternalError(msg));
            return true;
          }
          if (companionNew === 'owner-dm') {
            await safeSendText(ctx, ui.slash.companionDmNew ?? ui.slash.new);
            return true;
          }
          if (companionNew === 'rotated') {
            await safeSendText(ctx, ui.slash.companionLaneNew ?? ui.slash.new);
            return true;
          }
          if (typeof companionNew === 'object') {
            await safeSendText(ctx, companionNew.unavailable);
            return true;
          }
        }
        const prepared = await repo.prepareNewSession(ctx.botContextId, ctx.userId, ...scopeArgs);
        const auth = await turnRunner.getAuthStatusForRoute?.(prepared);
        if (auth ? !auth.ok : !(await turnRunner.hasAuthForRoute(prepared))) {
          await safeSendText(
            ctx,
            auth && ui.agent.authMissing
              ? ui.agent.authMissing({
                  ...auth,
                  agentKind: prepared.agentKind,
                  model: prepared.model,
                })
              : ui.agent.apiKeyMissing,
          );
          return true;
        }
        if (adapter.sessions.createTaskOnNew !== false && repo.createFreshSession) {
          const identity: IdentityKey = {
            channel,
            botContextId: ctx.botContextId,
            userId: ctx.userId,
            ...(ctx.scopeKey ? { scopeKey: ctx.scopeKey } : {}),
          };
          const attachedTargetSessionId = bindingStore.get(identity);
          const { previous } = await repo.createFreshSession(
            ctx.botContextId,
            ctx.userId,
            ctx.scopeKey,
            prepared,
            attachedTargetSessionId
              ? { identity, targetSessionId: attachedTargetSessionId }
              : null,
          );
          if (attachedTargetSessionId) {
            await bindingStore.applyPersistedDetach(identity, attachedTargetSessionId);
          }
          if (previous) await turnRunner.disposeOneSession(previous.id);
          await safeSendText(ctx, ui.slash.new);
          return true;
        }
        if (adapter.sessions.createTaskOnNew) {
          throw new Error(`${channel} session rotation is not available`);
        }
        const existing = await repo.findActiveSession(ctx.botContextId, ctx.userId, ...scopeArgs);
        const row =
          existing ?? (await repo.createSession(ctx.botContextId, ctx.userId, ctx.scopeKey, prepared));
        if (existing) {
          await resetImSessionToChannelDefaults(row.id, adapter.config, prepared, adapter.channel);
        }
        await turnRunner.disposeOneSession(row.id);
        await safeSendText(ctx, ui.slash.new);
        return true;
      }

      case '/model': {
        if (!richIm) {
          await safeSendText(ctx, ui.slash.unknownCommand(cmd));
          return true;
        }
        if (threadScoped && threadUi) {
          await safeSendText(ctx, threadUi.perThreadConfigUnsupported);
          return true;
        }
        const target = await turnRunner.resolveRouteTarget(ctx.botContextId, ctx.userId, ...scopeArgs);
        if (!target) {
          await safeSendText(ctx, ui.agent.apiKeyMissing);
          return true;
        }
        const { row } = target;
        if (row.agentKind === 'acp') {
          const engine = await readImPluginEngine(row);
          const section = engine ? pluginEngineModelSection(engine) : null;
          if (!section) {
            await safeSendText(ctx, imText('imBot.text.shared.slash.pluginEngineModelsUnavailable'));
            return true;
          }
          await safeSendCard(ctx, cards.buildModelPickerCard({
            sessionId: row.id,
            agentKind: 'pi',
            sections: [section],
            currentModelId: row.model,
            currentProviderId: row.providerId,
            currentEffort: row.effort || null,
            defaultEffortByModel: Object.fromEntries(section.models.map((m) => [m.id, m.defaultEffort ?? ''])),
          })).catch((err: unknown) => log.error(`/model card send failed: ${err instanceof Error ? err.message : String(err)}`));
          return true;
        }
        const agentKind = row.agentKind;
        const currentProviderId = getSessionProvider(row.id) ?? row.providerId;
        const providers = row.agentDeviceId
          ? await readImRuntimePorts().readRemoteProviderViews(row.agentDeviceId)
          : await listImProviders();
        const visibilityOverride = row.agentDeviceId ? undefined : await readImRuntimePorts().prepareModelVisibility();
        const connected = connectedProvidersForAgent(providers, agentKind);
        const sections = buildProviderSections({
          providers: connected,
          agent: agentKind,
          selectedModelId: row.model,
          selectedProviderId: currentProviderId,
          isVisible: (pid, mid) => {
            const provider = connected.find((p) => p.id === pid);
            const model = provider ? getModel(provider, mid, agentKind) : undefined;
            return isModelVisible(
              visibilityOverride?.(agentKind, pid, mid),
              model?.defaultEnabled,
            );
          },
        });
        const spec = cards.buildModelPickerCard({
          sessionId: row.id,
          agentKind,
          sections,
          currentModelId: row.model,
          currentProviderId,
          currentEffort: row.effort || null,
          defaultEffortByModel: target.attached
            ? Object.fromEntries(
                sections.flatMap((s) => s.models.map((m) => [m.id, m.defaultEffort ?? row.effort])),
              )
            : undefined,
        });
        try {
          await safeSendCard(ctx, spec);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`/model card send failed: ${msg}`);
        }
        return true;
      }

      case '/exctr': {
        if (threadScoped && threadUi) {
          const all = bindingStore.listByIdentity(channel, ctx.botContextId, ctx.userId);
          if (all.length === 0) {
            await safeSendText(ctx, threadUi.exctrNothing);
            return true;
          }
          let detached = 0;
          for (const entry of all) {
            try {
              const r = await executeDetach(entry.identity, `${channel}-slash`);
              if (r.wasAttached) detached += 1;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              log.error(`${invocation} executeDetach(scope) threw: ${msg}`);
            }
          }
          await safeSendText(ctx, threadUi.exctrAllDone(detached));
          return true;
        }
        const identity: IdentityKey = {
          channel,
          botContextId: ctx.botContextId,
          userId: ctx.userId,
          ...(ctx.scopeKey ? { scopeKey: ctx.scopeKey } : {}),
        };
        try {
          const result = await executeDetach(identity, `${channel}-slash`);
          if (!result.wasAttached) {
            await safeSendText(ctx, ui.slash.notAttached);
          } else {
            await safeSendText(ctx, ui.slash.detachedBySlash);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`${invocation} executeDetach threw: ${msg}`);
          await safeSendText(ctx, imText('imBot.text.shared.slash.detachFailed', { error: msg }));
        }
        return true;
      }

      case '/ctr': {
        if (!richIm) {
          await safeSendText(ctx, ui.slash.unknownCommand(cmd));
          return true;
        }
        if (threadScoped && threadUi && richIm.threadKeyForMessage) {
          await startThreadControlFlow(richIm, adapter, cards, {
            botContextId: ctx.botContextId,
            userId: ctx.userId,
          });
          return true;
        }

        const identity: IdentityKey = {
          channel,
          botContextId: ctx.botContextId,
          userId: ctx.userId,
        };
        const attachedSessionId = bindingStore.get(identity);
        const currentAttachedTitle = attachedSessionId
          ? await readSessionTitle(attachedSessionId)
          : null;

        const projects = await listProjectsForControl();
        const spec = cards.buildControlPickerCard({
          botAppId: ctx.botContextId,
          projects,
          currentAttachedTitle,
        });
        const sent = await safeSendCard(ctx, spec);
        if (ctx.directChat && typeof sent === 'string') {
          enterDirectPicker(ctx.botContextId, ctx.userId, { ...ctx.directChat, messageId: sent, finishing: false });
        } else if (sent && !ctx.directChat) {
          enterControl(ctx.botContextId, ctx.userId);
        } else {
          log.error('/ctr picker card send failed — control NOT entered (avoid locking the user)');
        }
        return true;
      }

      case '/session': {
        const recentUi = ui.cards.control.recentSessions;
        if (!richIm || !recentUi) {
          await safeSendText(ctx, ui.slash.unknownCommand(cmd));
          return true;
        }
        const recent = await listRecentSessionsForPicker();
        const spec = cards.buildRecentSessionPickerCard({
          botAppId: ctx.botContextId,
          sessions: recent,
        });
        try {
          await safeSendCard(ctx, spec);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`/session card send failed: ${msg}`);
        }
        return true;
      }

      case '/project': {
        const projectUi = ui.cards.project;
        if (!richIm || !adapter.projectSwitching || !projectUi) {
          await safeSendText(ctx, ui.slash.unknownCommand(cmd));
          return true;
        }
        const identity: IdentityKey = {
          channel,
          botContextId: ctx.botContextId,
          userId: ctx.userId,
        };
        if (bindingStore.get(identity)) {
          await safeSendText(ctx, projectUi.attachedUnsupported);
          return true;
        }
        const [projects, current] = await Promise.all([
          listProjectsForControl({ projectsOnly: true }),
          repo.findActiveSession(ctx.botContextId, ctx.userId),
        ]);
        const currentName = workspaceDisplayName(
          current?.workingDir,
          ctx.botContextId,
          current?.workspaceKind,
        );
        const spec = cards.buildProjectPickerCard({
          botAppId: ctx.botContextId,
          projects,
          currentName,
        });
        try {
          await safeSendCard(ctx, spec);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`/project card send failed: ${msg}`);
        }
        return true;
      }

      case '/settings': {
        const render = ui.slash.settings;
        if (!render) {
          await safeSendText(ctx, ui.slash.unknownCommand(cmd));
          return true;
        }
        if (threadScoped && threadUi) {
          await safeSendText(ctx, threadUi.perThreadConfigUnsupported);
          return true;
        }
        const attachedSessionId = bindingStore.get({
          channel,
          botContextId: ctx.botContextId,
          userId: ctx.userId,
          ...(ctx.scopeKey ? { scopeKey: ctx.scopeKey } : {}),
        });
        const companionBound = !attachedSessionId && !!turnRunner.companionBotIdFor?.(ctx.botContextId);
        const companionRow = companionBound
          ? await turnRunner.peekCompanionRouteTarget?.(ctx.botContextId, ctx.userId, ...scopeArgs)
          : null;
        if (companionBound && !companionRow) {
          await safeSendText(ctx, ui.slash.companionManagedCommand ?? companionManagedCommandFallback());
          return true;
        }
        const row =
          companionRow ??
          (attachedSessionId ? await repo.peekSessionById(attachedSessionId) : null) ??
          (await repo.peekSession(ctx.botContextId, ctx.userId, ...scopeArgs));
        const effective = row ?? (await repo.prepareNewSession(ctx.botContextId, ctx.userId, ...scopeArgs));
        const workspace = workspaceDisplayName(
          effective.workingDir,
          ctx.botContextId,
          effective.workspaceKind,
        );
        const effectiveAgentLabel =
          effective.agentKind === 'acp'
            ? ((await readImPluginEngine({
                providerId: effective.providerId,
                agentDeviceId: effective.agentDeviceId,
              }))?.name ?? effective.agentKind)
            : effective.agentKind;
        await safeSendText(
          ctx,
          ((companionRow && ui.slash.settingsCompanion) || render)({
            workspace,
            agent: effectiveAgentLabel,
            model: effective.model,
            effort: effective.effort,
            permission: effective.permissionMode,
          }),
        );
        return true;
      }

      case '/permission': {
        if (threadScoped && threadUi) {
          await safeSendText(ctx, threadUi.perThreadConfigUnsupported);
          return true;
        }
        const target = await turnRunner.resolveRouteTarget(ctx.botContextId, ctx.userId, ...scopeArgs);
        if (!target) {
          await safeSendText(ctx, ui.agent.apiKeyMissing);
          return true;
        }
        const { row } = target;
        const context = permissionModeCommandContext(
          row.id,
          row.permissionMode,
          await turnRunner.getPermissionModes(row.agentKind, {
            sessionId: row.id, providerId: row.providerId, agentDeviceId: row.agentDeviceId,
          }),
        );
        if (!richIm) {
          const requested = commandArgs[0];
          if (!requested) {
            await safeSendText(ctx, renderTextPermissionModePicker(ui, context));
            return true;
          }
          const mode = resolvePermissionMode(context.modes, requested);
          if (!mode) {
            await safeSendText(ctx, renderTextPermissionModePicker(ui, context));
            return true;
          }
          const confirmedFullAccess = ['confirm', '确认'].includes(commandArgs[1]?.toLowerCase());
          const result = await turnRunner.changePermissionMode({
            sessionId: row.id,
            mode: mode.id,
            modes: context.modes,
            confirmedFullAccess,
          });
          await safeSendText(ctx, renderTextPermissionModeResult(ui, result));
          return true;
        }
        const spec = cards.buildPermissionModePickerCard({
          sessionId: row.id,
          agentKind: row.agentKind,
          modes: context.modes,
          currentMode: row.permissionMode,
        });
        try {
          await safeSendCard(ctx, spec);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`/permission card send failed: ${msg}`);
        }
        return true;
      }

      default:
        await safeSendText(ctx, ui.slash.unknownCommand(cmd));
        return true;
    }
  }

  return { handleSlashCommand };
}

function pluginEngineModelSection(engine: PluginEngineView): ProviderSection | null {
  const models = engine.models.filter((model) => !engine.disabledModels?.some((off) => off.id === model.id));
  if (models.length === 0) return null;
  return {
    provider: { id: engine.providerId, name: engine.name } as ProviderSection['provider'],
    models: models.map((model) => ({
      id: model.id,
      displayName: model.displayName || model.id,
      efforts: (model.efforts ?? []) as SectionModel['efforts'],
      defaultEffort: (model.defaultEffort ?? null) as SectionModel['defaultEffort'],
      contextWindow: 0,
    })),
  };
}

