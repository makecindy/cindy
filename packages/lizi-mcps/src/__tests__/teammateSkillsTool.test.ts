import { describe, expect, it } from 'vitest';

import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { registerTeammateSkillReader } from '../xdt-helper/teammate_skills.js';

function parse(result: { content: Array<{ type: string; text?: string }> }) {
  const block = result.content[0];
  if (block?.type !== 'text' || typeof block.text !== 'string') throw new Error('text expected');
  return JSON.parse(block.text) as Record<string, unknown>;
}

async function tasksGuide(): Promise<string> {
  const reg = new XdtHelperToolRegistry();
  registerTeammateSkillReader(reg);
  const result = await reg.call('read_teammate_skill', { name: 'tasks' });
  expect(result.isError).toBeFalsy();
  const payload = parse(result);
  expect(payload.name).toBe('tasks');
  return payload.body as string;
}

describe('Teammate tasks guide', () => {
  it('resolves an ambiguous task continuation instead of opening a new task', async () => {
    const guide = await tasksGuide();
    expect(guide).toContain('Before opening a task for a continuation or follow-up, if the target is unclear, first look up visible candidates (`list_tasks`, `list_sessions`) and, if still unsure, confirm with the user which task; never create a new task on your own.');
  });

  it('continues an explicitly identified existing task without extra confirmation', async () => {
    const guide = await tasksGuide();
    expect(guide).toContain('Continue an explicitly identified existing task with `target_session_id`');
    expect(guide).toContain('neither explicit case needs extra confirmation');
  });

  it('opens a new task only for an explicit new-task request without extra confirmation', async () => {
    const guide = await tasksGuide();
    expect(guide).toContain('omit it only for an explicit new-task request');
    expect(guide).toContain('neither explicit case needs extra confirmation');
  });

  it('describes creation results from the receipt and never promises a missing link or unconfirmed return', async () => {
    const guide = await tasksGuide();
    expect(guide).toContain('After creating a task, describe it from the actual receipt: an independent task (it does not report back on its own), its returned project membership, any link it returns (`sessionUrl` or `task_link`), and where results go');
    expect(guide).toContain('never mention a link that was not returned');
    expect(guide).toContain('do not promise results back to this chat unless the task has confirmed it will send them');
  });
});
