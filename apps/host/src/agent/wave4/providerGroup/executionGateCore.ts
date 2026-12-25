export const PROVIDER_GROUP_EXECUTION_GATE_NOTES = {
  role: 'Host 分组执行的显式生产门：属主装配的 openExecution 只在这里判定一次，门关着时不拼执行来源，bundle 不建执行核心；claim、设备接收门、原生历史搬迁、再平衡移动和续接都因此到不了执行核心。',
  default: '默认关：属主装配没收到门，或收到的门回答不是 true，都当关着。生产 main.ts 不传门，所以账号分配、会话切换和设备授权都有生产供给时，Host 也不建执行核心，不再靠某个前置口恰好为 null。',
  reads: '门只管执行核心。账号事实、订阅池调度读取、分组存储与命令读取照常供给，门关着时仍可读。',
  g1: '打开 G1 前 §11 第 12、13、14 条（drain 上界、重启误续跑、hold id 碰撞）必须先解决；现在由这道门挡住。打开时把能回答 true 的门交给属主装配，改动只在装配一处。',
  live: '每个 bundle 打开时读一次门，门的回答在 bundle 生命周期内不变；门改了之后下一个 bundle 才生效。',
} as const;

export interface ProviderGroupExecutionGate {
  open(): boolean;
}

export const PROVIDER_GROUP_EXECUTION_CLOSED: ProviderGroupExecutionGate = Object.freeze({ open: () => false });

export function providerGroupExecutionOpen(gate: ProviderGroupExecutionGate | undefined): boolean {
  return (gate ?? PROVIDER_GROUP_EXECUTION_CLOSED).open() === true;
}
