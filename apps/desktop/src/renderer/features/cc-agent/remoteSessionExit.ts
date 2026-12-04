/**
 * remoteSessionExit —— 远程会话「origin 从镜像消失时是否退回 /cc-agent」的纯决策。
 * ---------------------------------------------------------------------------
 * 从 CCAgentSessionView 抽出便于单测:打开的 device-link 远程会话,其 sessionId→deviceId origin
 * 从 remoteProjectsStore 消失时,要区分消失来因再决定去留(否则本机 relay 瞬时重连也会把用户
 * 踢出对话 + 误报「设备离线」,且 RemoteSessionBanner「重连中」状态形同虚设)。
 */

export interface RemoteSessionExitParams {
  /** store 里仍有该会话的 origin(sessionId→deviceId 仍在)。 */
  hasOrigin: boolean;
  /** 本会话曾被确认是远程会话(用于排除从来就是本机的会话)。 */
  wasRemote: boolean;
  /** 本机到 relay 的链路正在瞬时重连(linkStatus != online)。 */
  reconnecting: boolean;
  /** 最后已知的被控设备分片此刻是否仍在镜像里(仍在=仅该会话被删/移出,不是设备离场)。 */
  deviceStillOnline: boolean;
  /**
   * 最后已知的被控设备是否被明确移出镜像(访问撤销 / 关闭被控 / 停用控制 / 权威列表删除 / 共享结束)。
   * 区分「设备明确离场」与「整库 clear()（如渲染层重挂、HMR、退出前清理）」，
   * 避免整库重置时把连接未断的会话误判成「远程设备已结束本次远程连接」。
   */
  deviceExplicitlyRemoved: boolean;
}

export interface RemoteSessionExitDecision {
  /** 是否退回 /cc-agent。 */
  exit: boolean;
  /** 退回时是否提示「远程设备已结束本次远程连接」(仅设备被明确移出镜像时)。 */
  toastOffline: boolean;
}

/**
 * 决策表:
 *  - 仍有 origin / 从来不是远程会话 → 不退回。
 *  - 本机 relay 瞬时重连(origin 是断链 clear() 清掉的,被控端没真没)→ **不退回**(保留视图,
 *    让 banner 显示「重连中」,等 relay 回 online 再判)。
 *  - relay 在线但 origin 没了:
 *      · 设备分片仍在镜像里(会话被删/移出)→ 静默退回,不弹离线提示。
 *      · 设备被明确 removeDevice(撤销/关被控/删设备/共享结束)→ 退回并提示。
 *      · 整库 clear() 清空(渲染层重挂/HMR/停服竞态)→ **不退回也不提示**,等待镜像重建后再判。
 */
export function decideRemoteSessionExit(p: RemoteSessionExitParams): RemoteSessionExitDecision {
  if (p.hasOrigin || !p.wasRemote) return { exit: false, toastOffline: false };
  if (p.reconnecting) return { exit: false, toastOffline: false };
  if (p.deviceStillOnline) return { exit: true, toastOffline: false };
  if (!p.deviceExplicitlyRemoved) return { exit: false, toastOffline: false };
  return { exit: true, toastOffline: true };
}
