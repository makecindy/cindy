// @vitest-environment jsdom
import * as React from 'react';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { buildAgentTaskCardModel, type AgentTaskUpdate } from '@cindy/maker-shared/agent-task';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { subagentActivityLabelKey } from '@/device-link/piSubagentControl';
import { __test_internals as expansion, useFoldableExpandedState } from '@/session/expandedBlockMemory';
import { buildMessageHierarchyLayout } from '@/session/messageHierarchyLayout';
import { formatLocalizedDuration } from '@/session/sessionDurationFormat';
import { iconSize, iconStroke, lightColors } from '@/theme/tokens';
import { executeRenderer, rendererFunction, rendererSource } from './fixtures/messageRendererComponents';

const translate = vi.hoisted(() => {
  const labels: Record<string, string> = {
    'message.systemCard.modelLabel': 'Model',
    'message.usageCost.unknownModel': 'Model not recorded',
    'message.renderer.statusRunning': 'Running',
    'message.renderer.statusCompleted': 'Completed',
    'message.renderer.subagent': 'Subagent',
  };
  return (key: string) => labels[key] ?? key;
});
vi.mock('@/i18n', () => ({ i18n: { t: translate } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));

function existingConstant(name: string) {
  const declaration = rendererSource.statements.find(statement => ts.isVariableStatement(statement)
    && statement.declarationList.declarations.some(item => ts.isIdentifier(item.name) && item.name.text === name));
  if (!declaration) throw new Error('Message renderer constant was not found: ' + name);
  return declaration.getText(rendererSource);
}
type NativeProps = { children?: React.ReactNode; testID?: string; onPress?: () => void; expanded?: boolean;
  accessibilityLabel?: string; numberOfLines?: number; selectable?: boolean };
const View = ({ children, testID }: NativeProps) => createElement('div', { 'data-testid': testID }, children);
const Text = ({ children, testID, numberOfLines, selectable }: NativeProps) => createElement('span', {
  'data-testid': testID, 'data-lines': numberOfLines, 'data-selectable': selectable,
}, children);
const Header = ({ children, testID, expanded, accessibilityLabel, onPress }: NativeProps) => createElement('button', {
  'data-testid': testID, 'aria-expanded': expanded, 'aria-label': accessibilityLabel, onClick: onPress,
}, children);
const declarations = [
  existingConstant('AGENT_TASK_PROVIDER_LABEL'), existingConstant('PI_SUBAGENT_MAX_TASKS_PER_CALL'),
  ...['RenderItemView', 'AgentTaskCard', 'agentTaskStatusLabel', 'AgentTaskStatusIcon', 'buildAgentTaskMeta',
    'piRequestedTaskCount', 'FoldablePanel'].map(name => rendererFunction(name).getText(rendererSource)),
].join('\n');
const { RenderItemView } = executeRenderer<{ RenderItemView: React.ComponentType<any> }>(
  declarations + '; return { RenderItemView };', {
    useId: React.useId, useMemo: React.useMemo, useState: React.useState, useEffect: React.useEffect,
    useCallback: React.useCallback, useContext: React.useContext, useRecyclingState: React.useState,
    useFoldableExpandedState, TurnTopAnchorReleaseContext: React.createContext(null),
    useTranslation: () => ({ t: translate }), i18n: { t: translate },
    useTheme: () => ({ colors: lightColors }), useThemedStyles: () => ({}), makeStyles: () => ({}),
    View, Text, FoldableHeaderButton: Header, FoldBodyReveal: View, MessageListActionButton: Header,
    buildAgentTaskCardModel, parseMessageToolUse, formatCompactTokens, formatLocalizedDuration, subagentActivityLabelKey,
    buildMessageHierarchyLayout, iconSize, iconStroke, playHaptic: () => {},
    Bot: () => null, ChevronDown: () => null, ChevronRight: () => null, CircleCheck: () => null,
    CircleAlert: () => null, CircleStop: () => null, CircleDashed: () => null, CompactActivityIndicator: () => null,
    MESSAGE_CONTROL_TOUCH_SIZE: 44, logUnhandledRenderItem: () => {},
  });

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  expansion.reset();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); expansion.reset(); });

function task(update?: Partial<AgentTaskUpdate>, input: Record<string, unknown> = { task: 'Review', model: 'requested-only' }) {
  const toolName = update?.provider === 'codex' ? 'collab:spawn' : 'subagent';
  return {
    type: 'agent_task', key: 'subagent-model-fixture',
    toolCall: { label: toolName, source: {
      id: 'tool', clientId: 'tool', role: 'tool_use', sessionId: 'session', toolUseId: 'call',
      agentMeta: { model: 'parent-only' }, content: { toolName, toolUseId: 'call', input },
    } },
    ...(update ? { update: { provider: 'pi', taskId: 'call', status: 'running', ...update } } : {}),
  };
}
function show(item: ReturnType<typeof task>, screenWidth = 320) {
  act(() => root.render(createElement(RenderItemView, { item, actions: { screenWidth } })));
}
const header = () => host.querySelector<HTMLButtonElement>('[data-testid="message.agentTaskToggle"]')!;
const modelDetail = () => host.querySelector('[data-testid="message.agentTaskModel"]');
function expand() { act(() => header().click()); }

describe('mobile ordinary subagent card reported model', () => {
  it.each([320, 900])('shows its reported model in the folded and expanded card (%s)', width => {
    show(task({ model: 'child-model', usage: { totalTokens: 123 } }), width);
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(header().textContent).toContain('Model: child-model');
    expect(header().textContent).toContain('Running');
    expect(header().textContent).toContain('123 tokens');
    expect(modelDetail()).toBeNull();
    expand();
    expect(modelDetail()?.textContent).toBe('Model: child-model');
    expect(modelDetail()?.getAttribute('data-selectable')).toBe('true');
    expect(host.textContent).not.toContain('parent-only');
    expect(host.textContent).not.toContain('requested-only');
  });

  it.each([undefined, null, '', '   '])('keeps missing or cleared reported models unknown (%s)', model => {
    show(task({ model }));
    expect(header().textContent).toContain('Model not recorded');
    expand();
    expect(modelDetail()?.textContent).toBe('Model not recorded');
    expect(host.textContent).not.toContain('parent-only');
    expect(host.textContent).not.toContain('requested-only');
  });

  it('does not infer a model for older history without a task update', () => {
    show(task());
    expect(header().textContent).toContain('Model not recorded');
    expect(host.textContent).not.toContain('parent-only');
    expect(host.textContent).not.toContain('requested-only');
  });

  it('does not label known multi-receiver or multi-task cards with one model', () => {
    show(task({ provider: 'codex', model: 'possibly-one-model', receiverThreadIds: ['first', 'second'] }));
    expect(header().textContent).toContain('Model not recorded');
    expect(header().textContent).not.toContain('possibly-one-model');
    show(task({ model: 'possibly-one-model' }, { tasks: [
      { agent: 'first', task: 'Read' }, { agent: 'second', task: 'Review' },
    ] }));
    expect(header().textContent).toContain('Model not recorded');
    expect(header().textContent).not.toContain('possibly-one-model');
  });

  it('does not infer a single model from an old update for a known multi-receiver collaboration', () => {
    show(task({ provider: 'codex', model: 'partial-update-model' }, {
      prompt: 'Fan out', model: 'requested-only', receiverThreadIds: ['first', 'second'],
    }));
    expect(header().textContent).toContain('Model not recorded');
    expect(header().textContent).not.toContain('partial-update-model');
    expect(header().textContent).not.toContain('requested-only');
    expand();
    expect(modelDetail()?.textContent).toBe('Model not recorded');
  });

  it.each([['first'], ['first', 'first']])('retains a recorded model for one distinct input receiver (%s)', (...receiverThreadIds) => {
    show(task({ provider: 'codex', model: 'recorded-child' }, {
      prompt: 'One child', model: 'requested-only', receiverThreadIds,
    }));
    expect(header().textContent).toContain('Model: recorded-child');
    expect(header().textContent).not.toContain('requested-only');
  });

  it('updates the same expanded card and keeps the complete model text available', () => {
    const longModel = 'model-' + 'long-id-'.repeat(25);
    show(task({ model: 'first-model' }));
    expand();
    show(task({ model: longModel, status: 'completed' }));
    expect(header().getAttribute('aria-expanded')).toBe('true');
    const subtitle = [...header().querySelectorAll('span')].find(node => node.textContent?.includes(longModel));
    expect(subtitle?.getAttribute('data-lines')).toBe('1');
    expect(modelDetail()?.textContent).toBe('Model: ' + longModel);
    expect(modelDetail()?.hasAttribute('data-lines')).toBe(false);
    expect(host.textContent).not.toContain('first-model');
    show(task({ model: null, status: 'completed' }));
    expect(modelDetail()?.textContent).toBe('Model not recorded');
    expect(host.textContent).not.toContain(longModel);
  });

  it('keeps the existing running status and fold control', () => {
    show(task({ status: 'running', description: 'Existing description' }));
    expect(header().textContent).toContain('Running');
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).not.toContain('Existing description');
    expand();
    expect(header().getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('Existing description');
  });
});
