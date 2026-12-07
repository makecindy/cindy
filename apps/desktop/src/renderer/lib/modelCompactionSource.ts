/** 本机「全局自动压缩比例」（#12517）读取通道的回答，与 preload 的返回形状一致。 */
export interface GlobalCompactionView {
  pct: number;
  source: 'global' | 'default';
}
