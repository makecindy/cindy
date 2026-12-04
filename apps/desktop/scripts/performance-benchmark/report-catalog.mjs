// Each row defines an independently interpretable measurement. Shared observations have one owner.
import { PROCESS_TYPES } from './metrics.mjs';
const groups = `
A1 冷启动|editable ms 进程启动 可编辑DOM
A2 扩展加载|ready ms 开始发现 扩展入口可用;scan ms 异步插件扫描开始 扫描结束
A3 MCP初始化|list ms 启动传输 tools/list返回;listen ms 惰性HTTP桥开始监听 监听完成;initializeList ms 初始化RPC开始 工具目录返回
A4 Provider连接|catalog ms 请求模型目录 收到有效目录;connect ms 开始建立连接 连接可用
B1 首段可见|firstDom ms 提交 首段视口DOM
B2 流式更新|cadence Hz 首次DOM提交 最后DOM提交
B3 完整回复|terminal ms 提交 产品终态;turnTerminal ms task.turn开始 产品终态;layout ms 最终快照 对应行布局提交;awaitAcceptance ms 本地输入登记等待 同一输入绑定接纳;queueResidence ms 队列入队 同一输入出队;beforeEnqueue ms 本地输入登记 同一输入入队;afterDequeue ms 同一输入出队 同一输入接纳
B4 宿主开销|union ms 本轮首个宿主阶段 本轮末个宿主阶段
C1 上下文组装|restore ms 开始恢复 历史恢复完成;projection ms 投影调用 投影返回
C2 上下文长度曲线|prepare ms 固定字节档开始组装 请求体就绪
C3 token计数|estimate ms 计数函数进入 计数函数返回
C4 每轮预处理|payload ms 本轮恢复开始 payload就绪
D1 MCP工具往返|rpc ms 发出工具请求 同ID结果;toolService ms 子工具记录收到请求 子工具记录结果待写回
D2 工具冷启|coldCall ms 启动工具进程 首次调用返回
D3 工具结果序列化|encode ms 编码调用 编码返回
D4 工具并发|wall ms 首项派发 末项完成
D5 大结果持久化|resume ms 大结果追加 下轮恢复完成;restore ms 下轮历史恢复开始 恢复返回
E1 压缩耗时|compact ms compaction_start compaction_end
E2 摘要请求|response ms 摘要请求派发 对应响应结束;server ms 摘要请求服务端收到 响应写完
E3 压缩后重建|reconstruct ms 原生内部重建开始 原生内部重建结束
E4 多轮压缩|cycle ms 同profile前三次连续手动成功操作各自的start回执 同次end回执
F1 消息写入|append ms 开始追加 逻辑提交确认;encode ms 消息编码开始 消息编码返回
F2 长历史|routeToFirstDomMs ms 路由开始 首段DOM;responseToFirstDomMs ms Renderer调用返回 首段DOM;rendererInvokeMs ms Renderer调用 Renderer返回;mainIpcMs ms Main进入IPC Main返回IPC;readerMs ms 页Reader进入 页Reader返回;queryMs ms SQL准备 SQL读取结束;decodeMs ms 解码开始 行映射结束;resultSerializeMs ms 页结果编码开始 页结果编码结束;pageMs ms SQLite页调用开始 页调用返回
F3 Fork与clone|readable ms 发起分叉 子历史可读;call ms 分叉调用 分叉返回;firstRead ms 返回后首次读子文件开始 读取返回
F4 文件增长|nativeBytes B 会话文件创建 第N轮写后文件总长度;deltaBytes B 本轮写前 本轮写后;databaseBytes B 写入开始 第N条提交;walBytes B 写入开始 第N条提交;shmBytes B 写入开始 第N条提交
G1 历史滚动|operation ms 滚动开始 滚动操作结束;frame ms 前一rAF 本次rAF
G2 增量呈现|oldestAge ms 最早增量入站 该批DOM提交;latestAge ms 最新增量入站 该批DOM提交
G3 Markdown渲染|ready ms 渲染开始 DOM就绪
G4 输入响应|input ms 输入事件 编辑器DOM
H1 空闲CPU|cpu percent 空闲采样窗口开始 窗口结束
H2 活跃CPU|cpu percent 活跃采样窗口开始 窗口结束;driverCpu s 驱动进程创建 本次CPU采样
H3 进程内存|heap MiB 首次heap采样 最后heap采样
H4 内存增长|heapGrowth MiB 首次heap采样 最后heap采样
H5 大输出内存|peak MiB 输出加载 清除前工作集峰值;recovery MiB 清除后3秒 回落窗口结束时段的工作集中位数
H6 磁盘IO|physical B 物理设备窗口开始 物理设备窗口结束;logical B 进程IO窗口开始 进程IO窗口结束
H7 网络|firstByte ms 请求派发 首字节;body B 开始读取 响应流结束;request B 接收请求正文开始 正文接收结束
I1 长期退化|cycle ms 第N次操作开始 第N次操作结束
I2 稳定性|failed percent 已尝试操作 失败结算;timeout percent 已尝试操作 超时结算
I3 断线恢复|recover ms 连接中断 同实例重新可用
I4 并发争抢|wall ms 并发组启动 最后一轮终态;session ms 并发组内派发单轮 单轮终态
`.trim();
const curves = new Set(['F4', 'C2', 'E4', 'I1']);
export const catalog = groups.split('\n').map((line) => {
  const [heading, body] = line.split('|');
  const [id, title] = heading.split(' ');
  const specs = body.split(';');
  if (id === 'H2') specs.push('probeCpu percent 同一采样器自有进程前次CPU读数 同身份本次CPU读数');
  if (id === 'F2')
    specs.push(
      'readWait ms Reader请求数据 返回数据',
      'projection ms 页投影开始 投影结束',
      'hydration ms 补全开始 补全结束',
      'validation ms 校验开始 校验结束',
    );
  for (const process of PROCESS_TYPES) {
    if (['H1', 'H2'].includes(id)) specs.push(process + ' percent 进程类型采样窗口开始 窗口结束');
    if (id === 'H3') specs.push(process + ' MiB 进程类型工作集采样开始 采样结束');
    if (id === 'H4') specs.push(process + ' MiB 同PID首次采样 同PID最后采样');
  }
  return {
    id,
    title,
    required: !['E3', 'I3'].includes(id),
    requirementReason: ['E3', 'I3'].includes(id) ? 'Optional capability; execute only when explicitly selected' : null,
    source: { file: 'docs/performance/engine-coverage-matrix.md', row: id },
    applicablePlatforms: ['win32', 'darwin', 'linux'],
    applicableEngines: ['A1', 'G1', 'G3', 'G4'].includes(id)
      ? ['shared']
      : ['shared', 'pi', 'codex', 'claude'],
    scenario: title,
    references: id === 'B2' ? ['G2.oldestAge', 'G2.latestAge'] : id === 'C2' ? ['C4.payload'] : [],
    metrics: specs.map((spec) => {
      const [name, unit, start, end] = spec.split(' ');
      const statistic =
        id === 'I2'
          ? 'failures/attempted'
          : curves.has(id)
            ? 'ordered-points'
            : id === 'B4'
              ? 'interval-union'
              : 'per-recording-distribution';
      return {
        id: id + '.' + name,
        required: !['E3', 'I3'].includes(id),
        unit,
        start,
        end,
        statistic,
        definitionVersion: (id === 'E4' && name === 'cycle') || (name === 'other' && ['H1', 'H2', 'H3', 'H4'].includes(id)) ? 2 : 1,
        direction:
          unit === 'Hz'
            ? 'higher'
            : id === 'F4' || id === 'H6' || (id === 'H7' && unit === 'B')
              ? 'context'
              : 'lower',
        target: {
          status: 'uncalibrated',
          value: null,
          reference: 'docs/performance/performance-metric-roadmap.md',
        },
        evidence: 'source SHA-256 + JSON pointer',
      };
    }),
  };
});
export const definitions = new Map(
  catalog.flatMap((group) => group.metrics.map((metric) => [metric.id, metric])),
);
