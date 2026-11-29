export default {
  name: 'companion-context-ring',
  entry: './companion-context-ring-fixture.tsx',
  viewport: { width: 760, height: 220 },
  real: 'ContextCapacityRing 伙伴态: 隐藏窗口档位、未知用量显示「—」、已知快照显示占用百分比',
  notCovered: '完整伙伴页布局、压缩请求、IPC 与远程设备; 由针对性单测与桌面构建验收覆盖',
  cases: {
    known: { about: '收到有效用量快照后显示已用量与窗口', data: {} },
    unknown: { about: '尚无运行期读数时显示未知而不是 0%', data: {} },
    default: { about: '已知快照与未知读数对照', data: {} },
  },
};
