import { createHash } from 'node:crypto';
import type { Schedule } from '@cindy/maker-scheduler';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { projectOutboundImText } from '../im/shared/outboundRichAnswer.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { parseImTargetId, type ImOutboundAdapter } from '../mcp-integrations/imOutboundMcpServer.js';
import { type RunDelivery, advanceFeishuGroupGrantFingerprint, deliveryFingerprint, deliverySummary, readRunDeliveries, readScheduleGrant, reasonOf, saveRunDelivery, writeScheduleGrant } from './feishuDeliveryStore.js';

type Transport = Pick<ImOutboundAdapter, 'listTargets' | 'sendMessage'>;

export function createFeishuGroupDelivery(transport: Transport) {
  function account(assertCurrent?: () => void) {
    const snapshot = getCurrentDbClientSnapshot();
    return () => {
      if (!snapshot || snapshot !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) throw new Error('CARD_ACCOUNT_CHANGED');
      assertCurrent?.();
    };
  }

  function eligible(schedule: Schedule) {
    return schedule.executionMode !== 'script' && schedule.source !== 'project' && !schedule.groupDelivery;
  }

  async function targets(check: () => void) {
    check();
    const result = await transport.listTargets({ channel: 'feishu', refresh: true }, check);
    check();
    return result.targets.filter(target => target.channel === 'feishu' && target.kind === 'group' && !target.thread_id && target.can_send_text)
      .map(target => ({
        id: target.target_id,
        name: (target.name || target.chat_id).slice(0, 256),
        sender: (target.scope_name || target.scope_id).slice(0, 256),
      }));
  }

  function token(schedule: Schedule, target: string) {
    return createHash('sha256').update(JSON.stringify([activeOwnerScopeKey(), deliveryFingerprint(schedule, target)])).digest('hex');
  }

  return {
    async configure(schedule: Schedule, selected?: string | null, confirmation?: string, assertCurrent?: () => void, reload?: () => Promise<Schedule | null>) {
      if (!eligible(schedule)) return null;
      const check = account(assertCurrent);
      const current = readScheduleGrant(schedule.id);
      if (selected === null) {
        check();
        if (current?.groupTarget) await writeScheduleGrant(schedule.id, null, check);
        return { targets: [], authorized: false };
      }
      const groups = await targets(check);
      const choice = groups.find(group => group.id === selected);
      if (selected !== undefined && (!choice || token(schedule, selected) !== confirmation)) throw new Error('CARD_ROUTE_CHANGED');
      if (choice) {
        const latest = reload ? await reload() : schedule;
        check();
        if (!latest || !eligible(latest) || token(latest, choice.id) !== confirmation) throw new Error('CARD_ROUTE_CHANGED');
        await writeScheduleGrant(schedule.id, deliveryFingerprint(schedule, choice.id), check, undefined, {
          group: { target: choice.id, name: choice.name },
        });
        check();
      }
      const grant = readScheduleGrant(schedule.id);
      return {
        targets: groups.map(group => ({ ...group, token: token(schedule, group.id) })),
        selected: grant?.groupTarget,
        name: grant?.groupName,
        authorized: Boolean(grant?.groupTarget && grant.fingerprint === deliveryFingerprint(schedule, grant.groupTarget)),
      };
    },

    begin(schedule: Schedule, runId: string, signal: AbortSignal, reload: () => Promise<Schedule | null>, assertCurrent?: () => void) {
      const grant = readScheduleGrant(schedule.id);
      if (!grant?.groupTarget) return;
      const groupTarget = grant.groupTarget;
      const check = account(assertCurrent);
      const target = parseImTargetId(groupTarget);
      let expectedFingerprint = grant.fingerprint;
      const assertGrant = () => {
        check();
        const current = readScheduleGrant(schedule.id);
        if (signal.aborted || current?.generation !== grant.generation || current.fingerprint !== expectedFingerprint) throw new Error('CARD_ROUTE_CHANGED');
      };
      return {
        async advancePersistentBinding(previous: Schedule, next: Schedule): Promise<void> {
          if (!previous.persistentSession || previous.id !== schedule.id || next.id !== schedule.id
              || previous.targetSessionId === next.targetSessionId
              || deliveryFingerprint(previous, groupTarget) !== expectedFingerprint
              || deliveryFingerprint({ ...next, targetSessionId: previous.targetSessionId }, groupTarget) !== expectedFingerprint) return;
          const fingerprint = deliveryFingerprint(next, groupTarget);
          const checkRun = () => {
            check();
            if (signal.aborted) throw new Error('CARD_ROUTE_CHANGED');
          };
          if (await advanceFeishuGroupGrantFingerprint(schedule.id, { ...grant, fingerprint: expectedFingerprint }, fingerprint, checkRun)) {
            expectedFingerprint = fingerprint;
          }
        },
        async finish(text: string, silent: boolean) {
          if (!silent && !text.trim()) return;
          const existing = readRunDeliveries()(runId)?.text;
          if (existing === 'sent' || existing === 'UNKNOWN') return;
          let outcome: NonNullable<RunDelivery['text']>;
          try {
            check();
            if (silent) outcome = 'SILENT';
            else {
              assertGrant();
              const current = await reload();
              assertGrant();
              if (!current || !eligible(current) || (current.status === 'paused' && schedule.status !== 'paused')
                  || deliveryFingerprint(current, groupTarget) !== expectedFingerprint) throw new Error('CARD_ROUTE_CHANGED');
              if (!target || target.channel !== 'feishu' || target.kind !== 'group' || target.threadId) throw new Error('BOUND_SCOPE_UNAVAILABLE');
              const body = projectOutboundImText(text, { final: true, hideLocalImages: true }).trim();
              if (!body) return;
              await saveRunDelivery(runId, { text: 'UNKNOWN' }, assertGrant);
              assertGrant();
              const result = await transport.sendMessage(target, { text: body, threadId: null, idempotencyKey: 'schedule-' + runId }, assertGrant);
              outcome = result.ok ? 'sent' : reasonOf(new Error(result.errorCode));
            }
          } catch (error) {
            outcome = reasonOf(error);
          }
          try {
            await saveRunDelivery(runId, { text: outcome }, check);
          } catch {
            return deliverySummary({ text: outcome === 'sent' ? 'UNKNOWN' : 'FAILED' });
          }
          if (outcome !== 'sent' && outcome !== 'SILENT') return deliverySummary({ text: outcome });
        },
      };
    },
  };
}
