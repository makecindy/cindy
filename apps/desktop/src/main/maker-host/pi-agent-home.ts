import { app } from 'electron';
import path from 'node:path';

/**
 * Where the host puts each Pi session's agent home. Pi writes retained tool originals
 * under it, and the tool-result store trusts exactly this directory — one source for both.
 *
 * Kept out of `pi-host.ts` so the answer costs a caller nothing but `electron` and `path`:
 * a test that stubs part of the maker-host graph must not be dragged through Pi's startup.
 *
 * 轮 40-w4-t3 CRITICAL:远端 agentHome 承载 session 历史(sessions/*.jsonl,
 * 与 DB sdk_session_id 持久关联)—— 必须落远端持久目录, 不能用本机
 * userData(远端 fileOps 会创建含反斜杠的字面目录)或 /tmp(重启即丢)。
 * $HOME 由远端 fileOps 的 bash 统一展开;DB 里存 $HOME/... 字面, 跨会话
 * 一致。run-tmp 等短生命周期内容仍走 agentHome/run-tmp。
 */
export function desktopPiAgentHome(remoteHostId?: string | null): string {
  if (remoteHostId) return '$HOME/.xdt-server/v1/pi-agent-home';
  return path.join(app.getPath('userData'), 'pi-agent-home');
}
