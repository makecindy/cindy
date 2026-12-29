import type { ProviderShareDirectReceiptRoute as Route } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { directTaskKey } from './providerShareDirectQueueCore.js';

export const PROVIDER_SHARE_DIRECT_LEASE_CLOCK_NOTES = {
  role: '属主侧直接执行路由的截止时间同时看墙钟和单调时钟，取较早的一个；日志只存墙钟 expiresAt，墙钟回拨就会让过期路由复活，所以每代路由第一次被看到时另记一份单调截止。',
  reentry: '同一代路由（同任务、同执行设备、同 generation）只认第一次记下的截止，之后再看到、或执行设备对同一代再回一次续租，都只能取更早的截止，不能延长。新的一代才有新的截止。',
  restart: '重启后单调时钟从头计，按当时剩余的墙钟时长重新换算一次并钉住，最多按租约上限 30 分钟换算；之后墙钟再回拨也不再延长。记录满额被挤出后再看到同一代，同样最多给 30 分钟。',
} as const;

type Clock = { wall(): number; mono(): number };
type Deadline = { wall: number; mono: number };

export interface ShareDirectLeaseReply {
  generation: string;
  leaseDurationMs: number;
}

const key = (route: Route, generation = route.generation) =>
  JSON.stringify([directTaskKey(route), route.executorDeviceId, generation]);

const MAX_LEASE_MS = 30 * 60_000;

export function createShareDirectLeaseClock(clock: Clock = { wall: Date.now, mono: () => performance.now() }, limit = 4096) {
  const deadlines = new Map<string, Deadline>();

  function pin(id: string, next: Deadline) {
    const previous = deadlines.get(id);
    const deadline = previous ? { wall: Math.min(previous.wall, next.wall), mono: Math.min(previous.mono, next.mono) } : next;
    deadlines.delete(id);
    deadlines.set(id, deadline);
    while (deadlines.size > limit) deadlines.delete(deadlines.keys().next().value!);
    return deadline;
  }

  function observe(route: Route) {
    if (!Number.isFinite(route.expiresAt)) return { wall: -Infinity, mono: -Infinity };
    return pin(key(route), { wall: route.expiresAt, mono: clock.mono() + Math.min(route.expiresAt - clock.wall(), MAX_LEASE_MS) });
  }

  return {
    alive(route: Route) {
      const deadline = observe(route);
      return deadline.wall > clock.wall() && deadline.mono > clock.mono();
    },
    issue(previous: Route, reply: ShareDirectLeaseReply) {
      const duration = reply.leaseDurationMs;
      if (!reply.generation || !Number.isSafeInteger(duration) || duration <= 0 || duration > MAX_LEASE_MS) {
        throw new Error('Invalid direct lease reply');
      }
      const deadline = pin(key(previous, reply.generation), { wall: clock.wall() + duration, mono: clock.mono() + duration });
      const remaining = Math.min(deadline.wall - clock.wall(), deadline.mono - clock.mono());
      if (!(remaining > 0)) throw new Error('Direct lease already expired');
      return Math.floor(clock.wall() + remaining);
    },
    forget(route: Route) {
      deadlines.delete(key(route));
    },
  };
}

export type ShareDirectLeaseClock = ReturnType<typeof createShareDirectLeaseClock>;
