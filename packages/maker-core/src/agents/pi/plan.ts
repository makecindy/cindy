import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type { AgentEvent } from '../../types/events.js';

export type Step = { step: string; status: 'pending' | 'in_progress' | 'completed' };

export function isPiPlan(plan: unknown): plan is Step[] {
  return Array.isArray(plan) && plan.length <= 100 &&
    plan.every(item => item && typeof item.step === 'string' && item.step.length <= 1024 && item.step.trim() &&
      ['pending', 'in_progress', 'completed'].includes(item.status)) &&
    plan.filter(item => item.status === 'in_progress').length <= 1;
}

export function todoWritePlan(todos: unknown): Step[] | null {
  if (!Array.isArray(todos) || todos.length > 100) return null;
  const plan: Step[] = [];
  for (const item of todos) {
    if (!item || typeof item !== 'object') return null;
    const content = (item as { content?: unknown }).content;
    const status = (item as { status?: unknown }).status;
    if (typeof content !== 'string' || !content.trim() || content.length > 1024) return null;
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') return null;
    plan.push({ step: content.trim(), status });
  }
  return isPiPlan(plan) ? plan : null;
}

function widgetSteps(lines: unknown): Step[] | null {
  if (!Array.isArray(lines) || !lines.length || lines.length > 100) return null;
  const plan: Step[] = [];
  let active = false;
  for (const line of lines) {
    if (typeof line !== 'string' || line.length > 2048) return null;
    const match = /^([☐☑])\s+(.+)$/u.exec(stripVTControlCharacters(line).trim());
    if (!match) return null;
    const status = match[1] === '☑' ? 'completed' : active ? 'pending' : 'in_progress';
    if (status === 'in_progress') active = true;
    plan.push({ step: match[2].trim(), status });
  }
  return isPiPlan(plan) ? plan : null;
}

export class PiPlan {
  private current?: { id: string; plan: Step[]; native: boolean };

  widget(lines: unknown): AgentEvent | undefined {
    if (lines === undefined || (Array.isArray(lines) && !lines.length)) {
      return this.current?.native ? this.clear() : undefined;
    }
    const plan = widgetSteps(lines);
    return plan ? this.publish(plan, true) : undefined;
  }

  update(plan: Step[]): AgentEvent | undefined {
    if (this.current?.native) return;
    return plan.length ? this.publish(plan, false) : this.clear();
  }


  clearExplicit(): AgentEvent | undefined {
    if (this.current?.native) return undefined;
    const previous = this.current;
    this.current = undefined;
    return this.snapshot([], previous?.id ?? randomUUID());
  }

  clear(): AgentEvent | undefined {
    if (!this.current) return;
    const completed = this.current.plan.every(item => item.status === 'completed');
    this.current = undefined;
    if (completed) return;
    return this.snapshot([], randomUUID());
  }

  private publish(plan: Step[], native: boolean): AgentEvent | undefined {
    const previous = this.current;
    const id = previous?.id ?? randomUUID();
    this.current = { id, plan, native };
    if (previous && JSON.stringify(previous.plan) === JSON.stringify(plan)) return;
    return this.snapshot(plan, id);
  }

  private snapshot(plan: Step[], id: string): AgentEvent {
    return {
      type: 'tool_use', source: 'pi',
      data: { toolName: 'update_plan', toolUseId: `plan:pi-${id}`, runtimeActivity: 'snapshot', input: { plan } },
    };
  }
}
