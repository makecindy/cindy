export const EVALUATION_GUIDE: Record<'decisions' | 'rerank', readonly string[]> = {
  decisions: [
    'answers 以问题 ID 为键，一次调用的多道问题共用同一份 state。noul：noul 是「成立」的概率（0–1）。choice：choice 是概率最高的选项 ID，probabilities 是各选项的概率。',
    'score：score 是等级序号（从 0 开始，对应 criteria 数组位置）按概率加权的平均值，三个等级时在 0–2 之间；它不是百分制，通常也不是整数。各等级的概率见 probabilities，序号含义见 legend。',
    'box：box 的 left、top、right、bottom 是相对图片宽和高的 0–1 比例，不是像素。',
    '优先选择 execution_mode=native，它调用供应商的原生决策接口。按 capabilities.images、capabilities.box 和 capabilities.max_questions 选择支持图片、框选及所需题量的模型。max_questions 为 9007199254740991 表示宿主没有独立的题数上限，模型上下文和请求大小仍有限制。',
    'llm_simulated 是兜底方式。它通过普通聊天接口发送提示词并生成 JSON，比原生决策明显更慢、更贵，会产生完整的生成延迟与输出 token 消耗，概率由文本模型估计，未经原生决策校准。只有模拟可用时选轻量模型，在界面告知用户，避免高频或静默批量调用。',
    'source=cindy 使用 Cindy AI 额度。source=own 使用用户自己的供应商（subscription=true 为订阅），source=remote 使用远程电脑或共享供应商的额度。这两种来源的 estimated_cost 为 null。OpenAI 原生决策支持图片与最多 400 题，不支持 box。模拟决策仅支持文本，每次最多 40 题。',
  ],
  rerank: [
    'results 不含原文：index 是文本在 documents 中的下标（从 0 开始），relevance_score 越高越相关。',
    '分数只在同一次请求内可比，不同查询或不同模型之间不能直接比较；单段过长可能被模型截断。',
  ],
};
