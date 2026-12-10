export interface DecisionModelCapabilities {
  images: boolean;
  box: boolean;
  max_questions: number;
}

export interface DecisionModelExecution {
  execution_mode: 'native' | 'llm_simulated';
  capabilities: DecisionModelCapabilities;
}

export interface NativeDecisionUsage {
  input_tokens: number;
  output_tokens: 0;
  cached_tokens: number;
  cache_write_tokens: number;
}
