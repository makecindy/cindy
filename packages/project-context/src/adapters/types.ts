export interface RewriteInput {
  oldContent: string;
  diff: string;
  instruction: string;
}

export interface RefreshInput {
  oldContent: string;
  instruction: string;
  contextHint: string;
  cwd: string;
}

export interface AgentAdapter {
  name: string;
  rewriteKnowledge(input: RewriteInput): Promise<string>;
  refreshKnowledge(input: RefreshInput): Promise<string>;
}
