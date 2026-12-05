/**
 * 通用字符类先验（tokens / char）。
 *
 * 拟合方式：真实工具输出语料 + 4 个公开分词器（o200k_base、GLM-4.6、
 * DeepSeek-V3、Qwen2.5-7B-Instruct）联合最小二乘，每个分词器一个标量。
 * 语料与脚本见 toolfold-token-est/v2/exp_b7.py。
 *
 * 假名与谚文在工具输出语料中不出现（各 0 计数），其系数在联合拟合中退化
 * （分别落到 −20.4 与 35.4），不能用于估算。这里改用通用语料（mixed/zh/en/ja/ko
 * 2,872 语块）拟合的冻结值，保证含日韩文的载荷也有合理边界。
 */
import type { FeatureKey } from './features.js';

export type FeaturePrior = Record<FeatureKey, number>;

export const FEATURE_PRIOR: FeaturePrior = {
  han: 1.0094911173759804,
  kana: 0.636,
  hangul: 0.823,
  latin: 0.4119437756151267,
  digits: 1.6545273120083512,
  ws: 0.21146985362202927,
  punct: 0.3640439010422223,
  other: 3.1197739919388177,
};

/**
 * 岭回归正则强度（对应 z 空间，z = x / mean(x)）。
 *
 * 固定值，不按验证集挑选：按验证集挑会在不可辨识方向上选到与折叠内容
 * 相反的模式——离线实测绝对误差 0.6% 但有 4 个片段折叠误差 55%–68%。
 * 30 在 14 个片段上折叠误差中位 3.8%、最差 10.2%、无一崩坏。
 */
export const RIDGE_ALPHA = 30;

/** 先验 + 缩放下限：某类字符样本太少时不信任其自由系数。 */
export const MIN_FIT_SAMPLES = 24;
