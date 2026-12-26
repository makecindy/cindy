import { describe, expect, it } from 'vitest';
import {
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
  CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT,
  INTERRUPTED_TOOL_RESULT_GUIDANCE,
  isRemoteRunEndedContinuationPrompt,
  UI_ACTION_TRIGGER_PREFIX,
  isSyntheticTriggerText,
  isSyntheticTriggerContent,
  isContinuationMessage,
  isGhostAgentUserActionContent,
  syntheticTriggerKind,
  canContinueFailedTurn,
} from '../syntheticTrigger.js';

describe('synthetic trigger detection', () => {
  it('recognizes hidden content without searching attachments or quoted text', () => {
    const text = '[UI_ACTION_TRIGGER] Continue.';
    const envelope = { text, images: [], files: [] };
    for (const content of [text, envelope, JSON.stringify(envelope), ` \n${JSON.stringify(envelope)}`]) {
      expect(isSyntheticTriggerContent(content)).toBe(true);
    }
    for (const content of [null, 42, '{broken', {}, { text: null }, { text: 42 },
      `Quoting ${text}`, { text: `Quoting ${text}` }, JSON.stringify({ text: `Quoting ${text}` }),
      { text: 'Read the file', files: [{ text }] }, JSON.stringify({ content: text }), [{ text }],
    ]) expect(isSyntheticTriggerContent(content)).toBe(false);
  });
  it('requires host-confirmed failed input rather than arbitrary historical context', () => {
    const input = { error: 'Selected model is at capacity', retryText: null, running: false, hostCanContinue: true };
    expect(canContinueFailedTurn(input)).toBe(true);
    for (const patch of [{ error: null }, { retryText: 'original' }, { running: true }, { hostCanContinue: false },
      { error: '[REMOTE_LOCAL_ONLY_PROVIDER] local provider' },
      { error: 'LAZY_CREATE_FAILED: [REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] limit reached' },
      { error: '[DEVICE_LINK_CONTROL_DISABLED] disabled' }]) {
      expect(canContinueFailedTurn({ ...input, ...patch })).toBe(false);
    }
  });
  it('recognizes recovery in raw and hidden projections without treating every trigger as recovery', () => {
    for (const content of [CONTINUE_AFTER_ERROR_PROMPT, { text: CONTINUE_AFTER_ERROR_PROMPT }]) {
      expect(isContinuationMessage({ role: 'user', content })).toBe(true);
      expect(isContinuationMessage({ role: 'assistant', content })).toBe(false);
    }
    expect(isContinuationMessage({ role: 'user', content: '', isContinuationTrigger: true })).toBe(true);
    expect(isContinuationMessage({ role: 'user', agentMeta: { autoResume: true } })).toBe(true);
    expect(isContinuationMessage({ role: 'user', systemCardType: 'auto-resume' })).toBe(true);
    expect(isContinuationMessage({
      role: 'user',
      clientId: 'task-move-continue:task-1',
      content: `${UI_ACTION_TRIGGER_PREFIX}This task was just moved from "Laptop" to this computer ("Studio"), and continues here.`,
    })).toBe(true);
    expect(isContinuationMessage({
      role: 'assistant',
      clientId: 'task-move-continue:task-1',
      content: '',
    })).toBe(false);
    expect(isContinuationMessage({
      role: 'user',
      clientId: 'review-follow-up:run-1',
      content: `${UI_ACTION_TRIGGER_PREFIX}[Review result] report fixes`,
    })).toBe(true);
    expect(isContinuationMessage({
      role: 'assistant',
      clientId: 'review-follow-up:run-1',
      content: '',
    })).toBe(false);
    expect(isContinuationMessage({ role: 'user', content: `${UI_ACTION_TRIGGER_PREFIX} regenerate` })).toBe(false);
    expect(isContinuationMessage({ role: 'user', content: null })).toBe(false);
  });

  it.each([CONTINUE_AFTER_ERROR_PROMPT, CONTINUE_AFTER_APP_EXIT_PROMPT,
    `${CONTINUE_AFTER_ERROR_PROMPT}\n\n[CINDY_RECOVERY_CHECKPOINT v1]\nattempt 2`,
  ])('recognizes the same continuation across persisted content representations', (text) => {
    const envelope = { text, images: [], files: [] };
    for (const content of [text, envelope, JSON.stringify(envelope), ` \n${JSON.stringify(envelope)}`]) {
      expect(isContinuationMessage({ role: 'user', content })).toBe(true);
      expect(isContinuationMessage({ role: 'assistant', content })).toBe(false);
    }
  });

  it.each([null, '{broken', '{}', '{"text":42}', '{"text":null}', '[]',
    JSON.stringify({ text: `${UI_ACTION_TRIGGER_PREFIX} regenerate` }),
    JSON.stringify({ text: `Quoting ${CONTINUE_AFTER_ERROR_PROMPT}` }),
    JSON.stringify({ content: CONTINUE_AFTER_ERROR_PROMPT }),
    JSON.stringify([{ text: CONTINUE_AFTER_ERROR_PROMPT }]),
  ])('does not treat unrelated or malformed envelopes as recovery: %j', (content) => {
    expect(isContinuationMessage({ role: 'user', content })).toBe(false);
  });

  it('recognizes only validated user-action ghost agent continuations', () => {
    const ghostContinuation = {
      schemaVersion: 1,
      ghostId: 'mail',
      ghostVersion: '1.0.0',
      mode: 'continue',
      trigger: 'user-action',
      promptTemplate: '[UI_ACTION_TRIGGER]{{user_message}}\n{{event_json}}',
      userMessage: 'Sent',
      eventJson: '{}',
    };
    const content = {
      text: `${UI_ACTION_TRIGGER_PREFIX}Sent`,
      ghostAgent: ghostContinuation,
    };
    for (const value of [content, JSON.stringify(content)]) {
      expect(isContinuationMessage({ role: 'user', content: value })).toBe(true);
    }
    expect(isContinuationMessage({ role: 'assistant', content })).toBe(false);
    for (const ghostAgent of [
      { ...ghostContinuation, mode: 'new' },
      { ...ghostContinuation, mode: 'fork' },
      { ...ghostContinuation, trigger: 'background' },
      { ...ghostContinuation, schemaVersion: 2 },
      { ...ghostContinuation, ghostId: ' ' },
      { ...ghostContinuation, ghostId: undefined },
    ]) {
      const candidate = { text: `${UI_ACTION_TRIGGER_PREFIX}Sent`, ghostAgent };
      expect(isContinuationMessage({ role: 'user', content: candidate })).toBe(false);
      expect(isContinuationMessage({ role: 'user', content: JSON.stringify(candidate) })).toBe(false);
    }
    expect(isContinuationMessage({
      role: 'user',
      content: `{"text":"${UI_ACTION_TRIGGER_PREFIX}Sent","ghostAgent":`,
    })).toBe(false);
  });

  it('recognizes only validated user-action ghost agent new and fork tasks', () => {
    const ghostTask = {
      schemaVersion: 1,
      ghostId: 'mail',
      ghostVersion: '1.0.0',
      mode: 'new',
      trigger: 'user-action',
      promptTemplate: '[UI_ACTION_TRIGGER]{{user_message}}\n{{event_json}}',
      userMessage: 'Sent',
      eventJson: '{}',
    };
    for (const mode of ['new', 'fork']) {
      const candidate = {
        text: `${UI_ACTION_TRIGGER_PREFIX}Sent`,
        ghostAgent: { ...ghostTask, mode },
      };
      expect(isGhostAgentUserActionContent(candidate)).toBe(true);
      expect(isGhostAgentUserActionContent(JSON.stringify(candidate))).toBe(true);
      expect(isGhostAgentUserActionContent(candidate.ghostAgent)).toBe(false);
    }
    for (const ghostAgent of [
      { ...ghostTask, mode: 'continue' },
      { ...ghostTask, trigger: 'background' },
      { ...ghostTask, schemaVersion: 2 },
      { ...ghostTask, ghostId: ' ' },
      { ...ghostTask, ghostId: undefined },
      { ...ghostTask, mode: 'other' },
    ]) {
      const candidate = { text: `${UI_ACTION_TRIGGER_PREFIX}Sent`, ghostAgent };
      expect(isGhostAgentUserActionContent(candidate)).toBe(false);
      expect(isGhostAgentUserActionContent(JSON.stringify(candidate))).toBe(false);
    }
    expect(isGhostAgentUserActionContent(null)).toBe(false);
    expect(isGhostAgentUserActionContent('{"ghostAgent":')).toBe(false);
  });

  it('detects the magic prefix on raw text', () => {
    expect(isSyntheticTriggerText(`${UI_ACTION_TRIGGER_PREFIX} do something`)).toBe(true);
    expect(isSyntheticTriggerText('normal user message')).toBe(false);
    expect(isSyntheticTriggerText(`quoting ${UI_ACTION_TRIGGER_PREFIX} mid-text`)).toBe(false);
  });

  it('classifies continuation prompts vs generic triggers', () => {
    expect(syntheticTriggerKind(CONTINUE_AFTER_APP_EXIT_PROMPT)).toBe('continue');
    expect(syntheticTriggerKind(CONTINUE_AFTER_ERROR_PROMPT)).toBe('continue');
    expect(
      syntheticTriggerKind(
        `${CONTINUE_AFTER_ERROR_PROMPT}\n\n[CINDY_RECOVERY_CHECKPOINT v1]\nattempt 2`,
      ),
    ).toBe('continue');
    expect(syntheticTriggerKind(`${UI_ACTION_TRIGGER_PREFIX} regenerate the mivo image`)).toBe('generic');
    expect(syntheticTriggerKind('normal user message')).toBeNull();
  });

  it('keeps both continuation prompts prefixed so every consumer-side filter keeps working', () => {
    expect(isSyntheticTriggerText(CONTINUE_AFTER_APP_EXIT_PROMPT)).toBe(true);
    expect(isSyntheticTriggerText(CONTINUE_AFTER_ERROR_PROMPT)).toBe(true);
  });
});

describe('interrupted tool guidance', () => {
  const common = ' Review the conversation above to determine how far the task progressed, then continue from where it left off. Do not repeat steps that already completed and had external effects (messages or comments already sent, commits already pushed, files already written).';
  const legacyAppExit = '[UI_ACTION_TRIGGER] The previous turn was interrupted because the app exited mid-run.' + common;
  const legacyRemoteRunEnded = '[UI_ACTION_TRIGGER] The connection to the device executing this task was interrupted and the remote run has ended. The previous turn may or may not have completed.' + common;
  const guidance = 'If the interruption left the last tool call marked as failed, interrupted, canceled, or \'rejected by user\', that result came from the interruption, not from the user: check what actually took effect, then continue without asking the user about it.';

  it('keeps the app-exit prompt byte-for-byte compatible with older hosts', () => {
    expect(CONTINUE_AFTER_APP_EXIT_PROMPT).toBe(legacyAppExit);
    expect(syntheticTriggerKind(legacyAppExit)).toBe('continue');
    expect(syntheticTriggerKind(`${legacyAppExit}\n\n[CINDY_RECOVERY_CHECKPOINT v1]\nattempt 2`)).toBe('continue');
  });

  it('recognizes both remote-run prompts and appends the guidance to the new one', () => {
    expect(INTERRUPTED_TOOL_RESULT_GUIDANCE).toBe(guidance);
    expect(CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT).toBe(`${legacyRemoteRunEnded} ${guidance}`);
    for (const prompt of [legacyRemoteRunEnded, CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT]) {
      expect(isRemoteRunEndedContinuationPrompt(prompt)).toBe(true);
      expect(syntheticTriggerKind(prompt)).toBe('continue');
      expect(syntheticTriggerKind(`${prompt}\n\n[CINDY_RECOVERY_CHECKPOINT v1]\nattempt 2`)).toBe('continue');
      expect(isRemoteRunEndedContinuationPrompt(`Quoting ${prompt}`)).toBe(false);
    }
    expect(isRemoteRunEndedContinuationPrompt(CONTINUE_AFTER_ERROR_PROMPT)).toBe(false);
  });

  it('keeps generic error continuation wording intact', () => {
    expect(CONTINUE_AFTER_ERROR_PROMPT).toBe('[UI_ACTION_TRIGGER] The previous turn errored partway through.' + common);
  });
});
