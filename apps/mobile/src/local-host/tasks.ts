import type { Message } from '@earendil-works/pi-ai';

export interface PhoneTurnRecord {
  question: string;
  answer: string;
  state: 'running' | 'stopped' | 'interrupted' | 'failed' | 'done';
  time: number;
  tools: string[];
}

export interface PhoneTask {
  id: string;
  turns: PhoneTurnRecord[];
  source?: { deviceId: string; jobId: string; acknowledged?: boolean };
}

export function retainedTasks(tasks: PhoneTask[], now = Date.now()): PhoneTask[] {
  const cutoff = now - 30 * 86400000;
  let remaining = 2000000;
  const result: PhoneTask[] = [];
  for (const task of tasks.slice(0, 128)) {
    const last = task.turns.at(-1);
    if (!last || last.time < cutoff) continue;
    const turns = task.turns.length > 128 ? [task.turns[0], ...task.turns.slice(-127)] : [...task.turns];
    const trimmed = { ...task, turns };
    let size = JSON.stringify(trimmed).length;
    while (!result.length && size > remaining && turns.length > 2) {
      const [removed] = turns.splice(1, 1);
      size -= JSON.stringify(removed).length + 1;
    }
    if (size > remaining) break;
    result.push(trimmed);
    remaining -= size;
  }
  return result;
}

export function recoverTasks(serialized: string | null): PhoneTask[] {
  if (!serialized) return [];
  const tasks: PhoneTask[] = JSON.parse(serialized);
  for (const task of tasks) {
    for (const turn of task.turns) if (turn.state === 'running') turn.state = 'interrupted';
  }
  return tasks;
}

export function transcript(task: PhoneTask): Message[] {
  const messages: Message[] = [];
  let remaining = 24000;
  for (let i = task.turns.length - 1; i >= 0; i--) {
    const item = task.turns[i];
    if (item.state !== 'done') continue;
    remaining -= item.question.length + item.answer.length;
    if (remaining < 0) break;
    messages.unshift({ role: 'user', content: item.question, timestamp: item.time }, {
      role: 'assistant', api: 'openai-completions', provider: 'openai', model: 'phone',
      content: [{ type: 'text', text: item.answer }], timestamp: item.time, stopReason: 'stop',
      usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  }
  return messages;
}

export function updateTurn(tasks: PhoneTask[], task: PhoneTask, turn: PhoneTurnRecord) {
  return [{ ...task, turns: [...task.turns, { ...turn, tools: [...turn.tools] }] },
    ...tasks.filter(item => item.id !== task.id)];
}
