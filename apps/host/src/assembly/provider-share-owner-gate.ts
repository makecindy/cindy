import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import {
  configureProviderShareApprovalWindows, readProviderShareApprovalWindows, updateProviderShareApprovalWindows,
} from '../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import { providerShareMemberNotes } from '../../../desktop/src/main/device-link/providerShareMemberNotes.js';
import { decideProviderShareReshare } from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createShareApprovalWindows } from '../agent/wave4/providerShareApprovalWindowsCore.js';
import { createShareInboundManage, type ShareInboundManageSources } from '../agent/wave4/providerShareInboundManageCore.js';
import {
  createShareOwnerGate, type ShareGateWriter, type ShareOwnerGateSources, type ShareReshareDecide,
} from '../agent/wave4/providerShareOwnerGateCore.js';

export const HOST_PROVIDER_SHARE_OWNER_GATE_NOTES = {
  dormant: '7b B10 休眠工厂：不进 hostIpcEntries、不注册通道、不被生产模块加载，不起计时器，也不新增常驻写者；写闸由调用方传入（7b 合装的那一份）。',
  files: '免打扰窗口、成员备注、转分享记录都是属主作用域下与桌面同名的文件（provider-share-approval-windows.json、provider-share-member-notes.json、provider-share-reshare.json），读写复用桌面 store，格式不变；后两个桌面 store 的路径写死在属主作用域下，所以写闸事务的文件也固定取 ownerScopedUserDataPath，不另开路径参数，事务锁的文件与 store 实际落盘的文件始终是同一个。',
  wiring: '合装时用 gate.local 先包属主写端口和转分享端口，再交给按路由合并和按操作钉住授权的那两层（本闸必须在最内层，提交后的放宽才不会被外层的 hold 核对挡掉）；属主写的生命周期改传 gate.lifecycle(生命周期)，免打扰窗口、成员备注传 gate.approvalWindows、gate.memberNotes；转分享的存储和中止传 gate.reshares、gate.abortRuns。这些都要改现有合装文件，归第 7 单。',
  configurer: '本工厂构造即配置桌面免打扰窗口单例；远端管理出站在构造时也会配置它，合装须让出站改用 windows.watch 并不再配置，过渡期两边都必须指向同一个属主作用域文件。整个进程只构造一次本工厂。',
  inbound: 'inbound(…) 返回远控入站处理，必须拿合装里同一条钉住授权的本地端口链、同一份写闸和免打扰窗口；peers 接设备链路的控制者许可（同账号、远控开启、未撤销）和链路关闭代次，changed 接与本机目录相同的属主变更推送。',
} as const;

export interface HostProviderShareOwnerGateDeps {
  writer: ShareGateWriter;
  scopeKey?(): string;
  abortRuns?: ShareOwnerGateSources['abortRuns'];
  notes?: Pick<ShareOwnerGateSources['notes'], 'set'>;
  decide?: ShareReshareDecide;
}

export function createHostProviderShareOwnerGate(deps: HostProviderShareOwnerGateDeps) {
  const scoped = (name: string) => ownerScopedUserDataPath(name);
  const notes = deps.notes ?? providerShareMemberNotes;
  const decide = deps.decide ?? decideProviderShareReshare;
  const windows = createShareApprovalWindows({
    writer: deps.writer,
    store: { configure: configureProviderShareApprovalWindows, read: readProviderShareApprovalWindows, update: updateProviderShareApprovalWindows },
    file: () => scoped('provider-share-approval-windows.json'),
    scopeKey: () => deps.scopeKey?.() ?? activeOwnerScopeKey(),
  });
  const gate = createShareOwnerGate({
    writer: deps.writer,
    windows,
    notes: { file: () => scoped('provider-share-member-notes.json'), set: (memberId, note, check) => notes.set(memberId, note, check) },
    reshares: { file: () => scoped('provider-share-reshare.json'), decide },
    ...(deps.abortRuns ? { abortRuns: deps.abortRuns } : {}),
  });
  return {
    gate,
    windows,
    inbound: (sources: Omit<ShareInboundManageSources, 'gate' | 'windows'>) => createShareInboundManage({ ...sources, gate, windows }),
  };
}

export type HostProviderShareOwnerGate = ReturnType<typeof createHostProviderShareOwnerGate>;
