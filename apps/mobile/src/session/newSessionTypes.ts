export type NewSessionAgentKind = 'claude-code' | 'codex' | 'pi';

export interface RecentWorkspaceOption {
  workingDir: string;
  title: string;
  sessionCount: number;
  lastActivityAt: string;
}

export interface NewSessionRuntime {
  agentKind: NewSessionAgentKind;
  model: string;
  effort: string;
  /**
   * 来源(供应商)id;null = 跟随被控端默认路由。跟随最近会话 / 取模型列表首项时连同
   * model 一起带出 —— 只带 model 不带来源会把自定义供应商模型(如 deepseek-v4-flash)
   * 回落到默认网关,网关无该裸 id → 400 Invalid model name(#1898)。
   */
  providerId: string | null;
}
