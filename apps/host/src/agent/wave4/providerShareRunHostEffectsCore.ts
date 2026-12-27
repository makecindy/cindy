import type { ShareMemberEffects } from './providerShareMembershipCore.js';

export const PROVIDER_SHARE_RUN_HOST_EFFECTS_NOTES = {
  role: '把设备链路里实际运行来宾任务的同一个活 runHost 暴露成成员结清要的三个副作用：在跑的控制者、中止、严格清理。不另建 runHost，也不只借 dispatch 的 activeControllers。',
  generation: '每次调用都钉住调用时的 runHost 实例；调用结束时 runHost 被换掉（设备链路重建）就报错，让调用方按失败处理而不是当作已清干净。',
  abort: '中止是收紧方向，失权、换号或作用域变了也照样执行，只要求 runHost 还是同一个；结清在退役旧代次时正要靠它。',
  purge: '严格清理只在当前作用域有效时开始；调用方的检查和 runHost 未换两项合成同步检查，既放进匹配函数，也作为 runHost 清理的写闸传入。runHost 在结束运行、清理运行文件、读索引、删目录、清历史和原生记录、排队写索引真正执行以及原子替换前都会再核，中途失权就停在下一个不可逆动作之前，已发起的删除排空后报错，不改写后续代次的索引。结束后再核一次，失败就不让成员结清确认。没有 runHost 时严格清理直接失败，不宣告清干净。',
  history: '历史、guest-sessions 索引和原生残留由 runHost 的严格清理负责：requireComplete 为真时缺少原生记录清理端口或清理失败都会抛错；成员结清随后按 guest-sessions 索引核对是否还有残留，有残留同样不确认。',
} as const;

type Match = (controller: string) => boolean;

export interface ShareRunHost {
  activeControllers(): readonly string[];
  abortControllers(match: Match): Promise<void>;
  purgeControllers(match: Match, requireComplete?: boolean, guard?: () => void): Promise<void>;
}

export interface ShareRunHostSources {
  host(): ShareRunHost | null;
  current(): boolean;
}

function changed(): never {
  throw new Error('Share run host changed');
}

export function createShareRunHostEffects(sources: ShareRunHostSources):
  Pick<ShareMemberEffects, 'activeControllers' | 'abortControllers' | 'purgeControllers'> {
  function pin(requireScope: boolean) {
    if (requireScope && !sources.current()) throw new Error('Share run host scope expired');
    const host = sources.host();
    const same = () => {
      if (sources.host() !== host) changed();
    };
    const check = () => {
      same();
      if (requireScope && !sources.current()) throw new Error('Share run host scope expired');
    };
    return { host, same, check };
  }

  return {
    activeControllers() {
      const { host, check } = pin(true);
      const controllers = host ? [...host.activeControllers()] : [];
      check();
      return controllers;
    },
    async abortControllers(match) {
      const { host, same } = pin(false);
      if (host) await host.abortControllers(match);
      same();
    },
    async purgeControllers(match, strict, check) {
      check();
      const pinned = pin(true);
      if (!pinned.host) {
        if (strict) throw new Error('Share run host is unavailable for strict cleanup');
        return;
      }
      const guard = () => {
        check();
        pinned.check();
      };
      const guarded: Match = controller => {
        guard();
        return match(controller);
      };
      await pinned.host.purgeControllers(guarded, strict, guard);
      check();
      pinned.check();
    },
  };
}
