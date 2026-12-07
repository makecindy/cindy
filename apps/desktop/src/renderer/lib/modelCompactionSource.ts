import type {
  ModelCompactionSource,
  ModelContextLimitView,
} from '../../shared/modelContextLimit';

/**
 * 压缩比例的**生效来源**，按「模型自定义 > 继承全局 > 内置默认」呈现。
 *
 * 兼容旧主机／旧镜像：全局层（#12517）上线前的回答没有 `source` 字段，那时
 * 非自定义一定落在内置默认上（没有可继承的全局值），所以按 `isCustomized`
 * 回退成 `custom` / `default`，绝不在旧数据上编造「继承全局」。
 * 无压缩策略时返回 null（调用方整行不显示）。
 */
export function compactionSourceOf(
  compaction: ModelContextLimitView['compaction'],
): ModelCompactionSource | null {
  if (!compaction) return null;
  const reported: ModelCompactionSource | undefined = compaction.source;
  return reported ?? (compaction.isCustomized ? 'custom' : 'default');
}
