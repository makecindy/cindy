import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Message, Model } from '@earendil-works/pi-ai';

export interface PhoneModel {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export function readPhoneModel(value: PhoneModel, development = false): PhoneModel | null {
  try {
    const url = new URL(value.baseUrl.trim());
    const local = development && ['localhost', '127.0.0.1', '10.0.2.2'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
      || url.username || url.password || url.search || url.hash
      || !value.model.trim() || !value.apiKey.trim()) return null;
    return { baseUrl: url.href.replace(/\/+$/, ''), apiKey: value.apiKey.trim(), model: value.model.trim() };
  } catch {
    return null;
  }
}

export interface PhoneTurn {
  model: PhoneModel;
  fetch: typeof fetch;
  text: string;
  history: Message[];
  tools: AgentTool[];
  signal: AbortSignal;
  onText(text: string): void;
  onTool(name: string): void;
}

export function answerText(message: AssistantMessage): string {
  return message.content.map(block => block.type === 'text' ? block.text : '').join('');
}

export async function runPhoneTurn(input: PhoneTurn): Promise<string> {
  if (input.signal.aborted) throw new Error('CANCELLED');
  const [{ Agent }, { streamSimple }] = await Promise.all([
    import('@earendil-works/pi-agent-core'), import('@earendil-works/pi-ai/api/openai-completions'),
  ]);
  if (input.signal.aborted) throw new Error('CANCELLED');
  const model: Model<'openai-completions'> = {
    api: 'openai-completions', provider: 'openai', id: input.model.model, name: input.model.model,
    baseUrl: input.model.baseUrl, reasoning: false, input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 4096,
  };
  let steps = 0;
  const agent = new Agent({
    initialState: { model, tools: input.tools, messages: input.history },
    toolExecution: 'sequential',
    streamFn: (_, context, options) => {
      if (input.signal.aborted || ++steps > 16) throw new Error('STOPPED');
      return streamSimple(model, context, {
        ...options, apiKey: input.model.apiKey, fetch: input.fetch, maxRetries: 0,
      });
    },
  });
  const abort = () => agent.abort();
  input.signal.addEventListener('abort', abort);
  const unsubscribe = agent.subscribe(event => {
    if (input.signal.aborted) return;
    if (event.type === 'message_update' && event.message.role === 'assistant') {
      const text = answerText(event.message);
      if (text.length > 64000) {
        agent.abort();
        return;
      }
      input.onText(text);
    }
    if (event.type === 'tool_execution_start') input.onTool(event.toolName);
  });
  try {
    await agent.prompt(input.text);
    const last = agent.state.messages.at(-1);
    if (input.signal.aborted) throw new Error('CANCELLED');
    if (last?.role !== 'assistant' || last.stopReason !== 'stop' || !answerText(last).trim() || answerText(last).length > 64000) {
      throw new Error(steps > 16 ? 'STEP_LIMIT' : 'MODEL_FAILED');
    }
    return answerText(last);
  } finally {
    unsubscribe();
    input.signal.removeEventListener('abort', abort);
  }
}
