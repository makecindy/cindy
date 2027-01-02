import { describe, expect, it, vi } from 'vitest';
import {
  askQuestionOptions,
  splitQuestionReferences,
  answeredAsyncQuestionRequestId,
  asyncQuestionNeedsSupplement,
  asyncQuestionReplyDisplayText,
  clarifyAsyncQuestionReplyForModel,
  codexImportUserContentForDisplay,
  formatAsyncQuestionReplyDisplay,
  formatAsyncQuestionSupplement,
  placeAnsweredAsyncQuestionsAtReplies,
  parseAsyncQuestionReplyWireText,
  withdrawnQuestionDraftText,
  buildAskQuestionProgressSummary,
  buildAskQuestionReviewPresentation,
  buildAskUserFollowUpIndex,
  buildAskUserQuestionDecision,
  classifyAskUserCard,
  findAskQuestionContextTarget,
  normalizeAndStampAskUserDecision,
  parseAskUserFollowUpClientId,
  buildIssueConfirmDecision,
  buildIssueConfirmDecisionSummary,
  buildIssueConfirmReviewPresentation,
  buildInteractionResolveActionPresentation,
  buildPendingInteractionQueuePresentation,
  buildPermissionDecision,
  buildPermissionDecisionSummary,
  buildPermissionReviewPresentation,
  hasPluginInstallAlwaysAllowForge,
  isPluginInstallAlwaysAllowForge,
  PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE,
  buildPlanReviewDecision,
  buildPlanReviewDecisionSummary,
  buildPlanReviewEvidencePresentation,
  buildPluginSetupCancelDecision,
  buildRemotePluginSetupPresentation,
  canStartInteractionResolve,
  encodeMultiSelectAnswer,
  encodeSingleSelectAnswer,
  extractPlanOutline,
  describePermissionAction,
  formatPermissionInput,
  interactionBlocksRemoteComposer,
  pendingInteractionsBlockRemoteComposer,
  isFreeTextAskOptionLabel,
  normalizeAskQuestions,
  parseRecommendedOptionLabel,
  normalizeIssueConfirm,
  permissionRiskSummary,
  permissionTitle,
  remoteInteractionHandling,
  selectActivePendingInteraction,
  selectionFromAnswer,
  sessionScopedPermissionSuggestions,
  sortPendingInteractions,
  visibleAskOptions,
  type AskQuestionContextMessage,
  type PendingInteractionLike,
} from '../interaction.js';

it('restores the composer for collapsed questions while another approval still blocks it', () => {
  const question = { request: { kind: 'ask_user_question', requestId: 'q', delivery: 'async' } };
  const permission = { request: { kind: 'permission', requestId: 'p' } };
  expect(pendingInteractionsBlockRemoteComposer([question])).toBe(true);
  expect(pendingInteractionsBlockRemoteComposer([question], ['q'])).toBe(false);
  expect(pendingInteractionsBlockRemoteComposer([question, permission], ['q', 'p'])).toBe(true);
});

describe('interaction shared model', () => {
  it.each<[string, string, boolean]>([
    ['Recommended: Use SQLite', 'Use SQLite', true],
    ['推薦：採用甲案', '採用甲案', true],
    ['(Recommended) Phase 1 完整对齐（推荐）：域名迁移', 'Phase 1 完整对齐：域名迁移', true],
    ['[推荐] 使用补丁', '使用补丁', true],
    ['保留现状(推荐)', '保留现状', true],
    ['保留現狀（推薦）', '保留現狀', true],
    ['Keep — Recommended', 'Keep', true],
    ['Use (Recommended: custom (local) mode)', 'Use (custom (local) mode)', true],
    ['Missing (Recommended, close with `)`', 'Missing (Recommended, close with `)`', false],
    ['Small[recommended]diff', 'Small diff', true],
    ['Alt + 1..9（推荐，改动最小）', 'Alt + 1..9（改动最小）', true],
    ['Patch (Recommended — minimal diff)', 'Patch (minimal diff)', true],
    ['Use (Recommended, keep `a  (Recommended).ts`)', 'Use (keep `a  (Recommended).ts`)', true],
    ['Keep `draft (Recommended).md` and `（推荐）`', 'Keep `draft (Recommended).md` and `（推荐）`', false],
    ['``keep ` (Recommended)   intact`` [Recommended]', '``keep ` (Recommended)   intact``', true],
    ['Recommended practices', 'Recommended practices', false],
    ['recommended-config.json', 'recommended-config.json', false],
    ['不推荐自动重启', '不推荐自动重启', false],
    ['  [Recommended]  ', '  [Recommended]  ', true],
    ['(not recommended)', '(not recommended)', false],
  ])('projects %s to its display label', (raw, displayLabel, recommended) => {
    expect(parseRecommendedOptionLabel(raw)).toEqual({ displayLabel, recommended });
  });

  it('honors an explicit recommendation on an otherwise literal option', () => {
    const raw = ' Keep `(Recommended)` ';
    const questions = normalizeAskQuestions([{ question: 'Keep?', options: [{ label: raw, recommended: true }] }]);
    const [option] = questions[0].options!;
    expect(parseRecommendedOptionLabel(option.label, option.recommended)).toEqual({
      displayLabel: raw, recommended: true,
    });
    expect(formatAsyncQuestionSupplement(questions, { 'Keep?': raw })).toBe(`> Keep?\n\n${raw}`);
  });

  it('distinguishes a JSON label and typed JSON from an encoded choice with a note', () => {
    const label = '["1"] (Recommended)';
    const jsonLabel = '["2"]';
    const question = { question: 'Choose?', options: [{ label }, { label: jsonLabel }] };
    const items = (answer: string) => classifyAskUserCard({
      questions: [question], answers: { 'Choose?': answer },
    }).items[0].answerItems;
    expect(items(jsonLabel)).toEqual([jsonLabel]);
    const custom = JSON.stringify([label]);
    expect(items(custom)).toEqual([custom]);
    expect(items(JSON.stringify([label, custom]))).toEqual([label, custom]);
  });

  it.each([
    { question: { question: 'Enter JSON' }, answer: '[]' },
    { question: { question: 'Enter JSON', options: [] }, answer: '[1,2]' },
    { question: { question: 'Enter JSON', options: [{ label: 'Other' }] }, answer: '["Other","details"]' },
    { question: { question: 'Choose', options: [{ label: 'A' }, { label: '其他' }] }, answer: '["其他","备注"]' },
  ])('keeps $answer as one answered history item', ({ question, answer }) => {
    const card = classifyAskUserCard({
      status: 'answered',
      questions: [question],
      answers: { [question.question]: answer },
    });
    expect(card.items[0]).toMatchObject({ status: 'answered', answerItems: [answer] });
  });

  it('finds question evidence without consuming prose or unsupported link targets', () => {
    expect(splitQuestionReferences('请查看 sidebar-layout-v1.html 或 https://example.com/view。再确认。')).toEqual([
      { text: '请查看 ' },
      { text: 'sidebar-layout-v1.html', href: 'sidebar-layout-v1.html' },
      { text: ' 或 ' },
      { text: 'https://example.com/view', href: 'https://example.com/view' },
      { text: '。再确认。' },
    ]);
    expect(splitQuestionReferences('[查看原型](<docs/my prototype.html>) 与 `src/app.ts:42`')).toEqual([
      { text: '查看原型', href: 'docs/my prototype.html' },
      { text: ' 与 ' },
      { text: 'src/app.ts:42', href: 'src/app.ts:42' },
    ]);
    expect(splitQuestionReferences('[坏链接](javascript:evil.html) data:evil.html')).toEqual([
      { text: '[坏链接](javascript:evil.html) data:evil.html' },
    ]);
    expect(splitQuestionReferences('请查看 页面.html:42 和 docs/设计稿/index.html')).toEqual([
      { text: '请查看 ' }, { text: '页面.html:42', href: '页面.html:42' },
      { text: ' 和 ' }, { text: 'docs/设计稿/index.html', href: 'docs/设计稿/index.html' },
    ]);
    expect(splitQuestionReferences('`src/app.ts:10-20` 和 [实现](src/app.ts:10-20)')).toEqual([
      { text: 'src/app.ts:10-20', href: 'src/app.ts:10-20' }, { text: ' 和 ' },
      { text: '实现', href: 'src/app.ts:10-20' },
    ]);
    const spacedPath = String.raw`C:\Program Files\Cindy\app.log`;
    expect(splitQuestionReferences(spacedPath)).toEqual([{ text: spacedPath }]);
    expect(splitQuestionReferences('`' + spacedPath + '`')).toEqual([{ text: spacedPath, href: spacedPath }]);
    expect(splitQuestionReferences('请查看 /tmp\n然后查看 notes.txt')).toEqual([
      { text: '请查看 ' }, { text: '/tmp', href: '/tmp' },
      { text: '\n然后查看 ' }, { text: 'notes.txt', href: 'notes.txt' },
    ]);
    const windowsHosts = String.raw`C:\Windows\System32\drivers\etc\hosts`;
    expect(splitQuestionReferences(windowsHosts)).toEqual([{ text: windowsHosts, href: windowsHosts }]);
    expect(splitQuestionReferences('/etc/hosts 和 /usr/bin/node')).toEqual([
      { text: '/etc/hosts', href: '/etc/hosts' }, { text: ' 和 ' },
      { text: '/usr/bin/node', href: '/usr/bin/node' },
    ]);
    expect(splitQuestionReferences('/etc/hosts, /usr/bin/node notes.txt')).toEqual([
      { text: '/etc/hosts', href: '/etc/hosts' }, { text: ', ' },
      { text: '/usr/bin/node', href: '/usr/bin/node' }, { text: ' ' },
      { text: 'notes.txt', href: 'notes.txt' },
    ]);
    expect(splitQuestionReferences('/etc/hosts 和 `' + windowsHosts + '` 与 [hosts](/etc/hosts)')).toEqual([
      { text: '/etc/hosts', href: '/etc/hosts' }, { text: ' 和 ' },
      { text: windowsHosts, href: windowsHosts }, { text: ' 与 ' },
      { text: 'hosts', href: '/etc/hosts' },
    ]);
    expect(splitQuestionReferences('请查看 HTTPS://en.wikipedia.org/wiki/Foo_(bar)。')).toEqual([
      { text: '请查看 ' },
      { text: 'HTTPS://en.wikipedia.org/wiki/Foo_(bar)', href: 'HTTPS://en.wikipedia.org/wiki/Foo_(bar)' },
      { text: '。' },
    ]);
  });

  it('keeps spaced UNC and file URL paths whole and recognizes UNC absolute references', () => {
    const spacedUnc = String.raw`\\nas\team\My Folder\report.pdf`;
    const chineseUnc = String.raw`\\nas\team\共享 文档\报告.pdf`;
    expect(splitQuestionReferences(`请确认 ${spacedUnc} 与 ${chineseUnc} 是否正确`)).toEqual([
      { text: `请确认 ${spacedUnc} 与 ${chineseUnc} 是否正确` },
    ]);
    const spacedFileUrl = 'file:///Users/alice/My Folder/report.pdf';
    expect(splitQuestionReferences(`请确认 ${spacedFileUrl} 是否正确`)).toEqual([
      { text: `请确认 ${spacedFileUrl} 是否正确` },
    ]);
    const uncDirectory = String.raw`\\nas\team\共享目录`;
    expect(splitQuestionReferences(uncDirectory)).toEqual([{ text: uncDirectory, href: uncDirectory }]);
    expect(splitQuestionReferences('`' + uncDirectory + '`')).toEqual([{ text: uncDirectory, href: uncDirectory }]);
    const uncFile = String.raw`\\nas\share\a.txt`;
    expect(splitQuestionReferences(`/tmp/foo ${uncFile}`)).toEqual([
      { text: '/tmp/foo', href: '/tmp/foo' }, { text: ' ' },
      { text: uncFile, href: uncFile },
    ]);
  });
  it('keeps original questions attached to late answers without including skipped questions', () => {
    expect(formatAsyncQuestionSupplement([{ question: 'Scope?\nDetails?', header: 'Scope' }, { question: 'Skipped?' }],
      { Scope: 'Mobile too', 'Skipped?': '' })).toBe('> Scope?\n> Details?\n\nMobile too');
    expect(formatAsyncQuestionSupplement([{ question: 'Q?' }], {})).toBe('');
  });


  it('keeps delayed-answer context outside the native reply and never sends an empty reply', () => {
    const question = { id: '["request_user_input_async","item",0]', question: 'Install?' };
    const text = formatAsyncQuestionSupplement([question], { [question.id]: 'Yes' }, { late: true });
    expect(text).toContain('</send_user_message_question_reply>\n\n<cindy_question_context>');
    expect(text).toContain('whether the question still applies');
    expect(text).toContain("not part of the user's answer or new authorization");
    expect(formatAsyncQuestionSupplement([question], {}, { late: true })).toBe('');
    expect(withdrawnQuestionDraftText('Details', ['A', 'B'])).toBe('A\nB\nDetails');
    expect(withdrawnQuestionDraftText('', [], '["A","B"]')).toBe('A\nB');
  });

  it('reads an answer as question and answer, including rows saved in the model format', () => {
    const question = { id: '["request_user_input_async","item",0]', question: 'Install?\nNow?' };
    const answers = { [question.id]: ' Yes ' };
    expect(formatAsyncQuestionReplyDisplay([question], answers)).toBe('> Install?\n> Now?\n\nYes');
    expect(formatAsyncQuestionReplyDisplay([question], {})).toBe('');
    expect(asyncQuestionReplyDisplayText(formatAsyncQuestionSupplement([question], answers, { late: true })))
      .toBe('> Install?\n> Now?\n\nYes');
    expect(asyncQuestionReplyDisplayText(formatAsyncQuestionSupplement([{ question: 'Q?' }], { 'Q?': 'A' }, { late: true })))
      .toBe('> Q?\n\nA');
    const unreadable = '<send_user_message_question_reply>\nnot a reply list\n</send_user_message_question_reply>';
    expect(asyncQuestionReplyDisplayText(unreadable)).toBe(unreadable);
    expect(parseAsyncQuestionReplyWireText(unreadable)).toBeNull();
    expect(parseAsyncQuestionReplyWireText('> Q?\n\nA')).toBeNull();
    expect(parseAsyncQuestionReplyWireText(formatAsyncQuestionSupplement([question], answers)))
      .toEqual({ displayText: '> Install?\n> Now?\n\nYes', hasAuthoredAnswer: true, isNativeFormat: true });
    expect(parseAsyncQuestionReplyWireText(formatAsyncQuestionSupplement([question], answers, { late: true })))
      .toEqual({ displayText: '> Install?\n> Now?\n\nYes', hasAuthoredAnswer: true, isNativeFormat: true });
    expect(parseAsyncQuestionReplyWireText(formatAsyncQuestionSupplement([{ question: 'Q?' }], { 'Q?': 'A' }, { late: true })))
      .toEqual({ displayText: '> Q?\n\nA', hasAuthoredAnswer: true, isNativeFormat: false });
  });

  it('formats pure-image async answers with question context and no fabricated path text', () => {
    const plain = { question: 'Which layout looks right?' };
    const native = { id: '["request_user_input_async","item",0]', question: 'Which layout looks right?' };
    expect(formatAsyncQuestionSupplement([plain], {}, { hasAttachments: true })).toBe('> Which layout looks right?');
    expect(formatAsyncQuestionReplyDisplay([plain], {}, { hasAttachments: true })).toBe('> Which layout looks right?');
    const nativePure = formatAsyncQuestionSupplement([native], {}, { late: true, hasAttachments: true });
    expect(nativePure).toContain('<send_user_message_question_reply>');
    expect(nativePure).toContain('"answer":""');
    expect(nativePure).toContain('<cindy_question_context>');
    expect(asyncQuestionReplyDisplayText(nativePure)).toBe('> Which layout looks right?');
    expect(parseAsyncQuestionReplyWireText(nativePure))
      .toEqual({ displayText: '> Which layout looks right?', hasAuthoredAnswer: false, isNativeFormat: true });
    expect(parseAsyncQuestionReplyWireText(formatAsyncQuestionSupplement([plain], {}, { late: true, hasAttachments: true })))
      .toEqual({ displayText: '> Which layout looks right?', hasAuthoredAnswer: false, isNativeFormat: false });
  });

  it.each(['original', 'clarified'])('projects %s late replies in Codex import history and retains authored JSON and attachments', (context) => {
    const questions = ['Format?', 'Delimiter?'].map((question, i) => ({
      id: JSON.stringify(['request_user_input_async', 'item', i]), question,
    }));
    const answers = { [questions[0].id]: 'CSV', [questions[1].id]: '[";", ","]' };
    const reply = formatAsyncQuestionSupplement(questions, answers, { late: true });
    const imageReply = formatAsyncQuestionSupplement(questions, {}, { late: true, hasAttachments: true });
    const wire = context === 'clarified' ? clarifyAsyncQuestionReplyForModel(reply) : reply;
    const imageOnly = {
      text: context === 'clarified' ? clarifyAsyncQuestionReplyForModel(imageReply) : imageReply,
      images: ['image'],
    };
    expect(asyncQuestionReplyDisplayText(wire)).toBe('> Format?\n\nCSV\n\n> Delimiter?\n\n[";", ","]');
    expect(parseAsyncQuestionReplyWireText(imageOnly.text)).toEqual({
      displayText: '> Format?\n\n> Delimiter?', hasAuthoredAnswer: false, isNativeFormat: true,
    });
    for (const id of ['import:imp-codex-session:3', 'codex-import:thread:3']) {
      expect(codexImportUserContentForDisplay(id, wire)).toEqual({ text: '> Format?\n\nCSV\n\n> Delimiter?\n\n[";", ","]' });
      expect(codexImportUserContentForDisplay(id, imageOnly)).toEqual({ text: '> Format?\n\n> Delimiter?', images: imageOnly.images });
      for (const text of ['{"text":"literal"}', '["one", "two"]', wire.replace('"question":', '"other":'), '```\n' + wire + '\n```']) {
        expect(codexImportUserContentForDisplay(id, text)).toEqual({ text });
      }
    }
    expect(codexImportUserContentForDisplay('import:imp-claude-session:3', wire)).toBe(wire);
    expect(codexImportUserContentForDisplay('ordinary', wire)).toBe(wire);
  });

  it('never supplements an accepted native answer', async () => {
    const read = vi.fn();
    expect(await asyncQuestionNeedsSupplement(async () => ({ accepted: true }), read, 'q1')).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['answered', 'cancelled', 'pending', 'missing'])('checks the original Host row after a lost receipt: %s', async (status) => {
    const result = asyncQuestionNeedsSupplement(async () => { throw new Error('lost receipt'); },
      async () => status === 'missing' ? undefined : JSON.stringify({ requestId: 'q1', status }), 'q1');
    if (status === 'answered') expect(await result).toBe(false);
    else if (status === 'cancelled') expect(await result).toBe(true);
    else await expect(result).rejects.toThrow('not confirmed');
  });

  it('does not deliver against a different question or a still-pending paused question', async () => {
    await expect(asyncQuestionNeedsSupplement(async () => ({ accepted: false }),
      async () => ({ requestId: 'other', status: 'cancelled' }), 'q1')).rejects.toThrow();
    await expect(asyncQuestionNeedsSupplement(async () => ({ accepted: false }),
      async () => ({ requestId: 'q1', status: 'pending' }), 'q1')).rejects.toThrow();
  });

  it('builds resolve action presentation for requestId, busy, invalid, and confirm states', () => {
    expect(buildInteractionResolveActionPresentation({
      label: '允许一次',
      requestId: 'p1',
    })).toEqual({
      disabled: false,
      disabledReason: null,
      label: '允许一次',
    });

    expect(buildInteractionResolveActionPresentation({
      label: '允许一次',
      confirmLabel: '确认允许一次',
      armed: true,
      requestId: 'p1',
    })).toMatchObject({
      disabled: false,
      label: '确认允许一次',
    });

    expect(buildInteractionResolveActionPresentation({
      label: '允许一次',
      requestId: null,
    })).toEqual({
      disabled: true,
      disabledReason: '这个远程交互缺少 requestId，无法回传决定。',
      label: '允许一次',
    });

    expect(buildInteractionResolveActionPresentation({
      label: '提交',
      busy: true,
      requestId: 'ask-1',
    })).toEqual({
      disabled: true,
      disabledReason: '正在把决定回传到电脑端，请不要重复提交。',
      label: '提交中',
    });

    expect(buildInteractionResolveActionPresentation({
      label: '确认提交',
      invalidReason: '补齐标题和正文后才能提交。',
      requestId: 'issue-1',
    })).toEqual({
      disabled: true,
      disabledReason: '补齐标题和正文后才能提交。',
      label: '确认提交',
    });
  });

  it('guards duplicate resolve submissions by requestId', () => {
    expect(canStartInteractionResolve({
      requestId: 'permission-1',
      submittingRequestId: null,
    })).toBe(true);
    expect(canStartInteractionResolve({
      requestId: 'permission-1',
      submittingRequestId: 'permission-1',
    })).toBe(false);
    expect(canStartInteractionResolve({
      requestId: null,
      submittingRequestId: 'permission-1',
    })).toBe(false);
  });

  it('builds decision summaries for pending interaction cards', () => {
    expect(buildPermissionDecisionSummary({
      toolName: 'Bash',
      riskSummary: null,
      canAlwaysAllow: true,
    })).toEqual({
      title: '可以只允许一次，也可以本任务总是允许',
      detail: '工具: Bash',
    });
    expect(buildPermissionDecisionSummary({
      toolName: 'Bash',
      riskSummary: 'danger',
      canAlwaysAllow: false,
    }).title).toBe('高风险授权需要二次确认');

    expect(buildAskQuestionProgressSummary({
      currentIndex: 1,
      total: 3,
      multiSelect: true,
    })).toEqual({
      title: '第 2/3 个问题',
      detail: '可多选，也可以输入其他回答。',
    });

    expect(buildPlanReviewDecisionSummary({
      outlineCount: 2,
      hasFilePath: true,
      edited: false,
    })).toEqual({
      title: '批准后电脑端会按计划继续执行',
      detail: '2 个章节 · 有计划文件',
    });
    expect(buildPlanReviewDecisionSummary({
      outlineCount: 0,
      hasFilePath: false,
      edited: true,
    })).toMatchObject({
      title: '已编辑计划，批准后按当前版本执行',
      detail: '无章节目录 · 无计划文件路径',
    });

    expect(buildIssueConfirmDecisionSummary({
      type: 'bug',
      canSubmit: false,
    })).toEqual({
      title: '补齐标题和正文后才能提交',
      detail: '类型: Bug',
    });
  });

  it('formats permission requests like the desktop prompt', () => {
    expect(formatPermissionInput('Bash', { command: 'pnpm test' })).toBe('pnpm test');
    expect(formatPermissionInput('Write', { file_path: '/repo/a.ts', content: 'x' })).toBe('/repo/a.ts');
    expect(permissionTitle({ kind: 'permission', requestId: 'p1', toolName: 'Bash' })).toBe(
      '允许使用 Bash?',
    );
  });

  it('builds compact permission review evidence for mobile approval cards', () => {
    const presentation = buildPermissionReviewPresentation({
      kind: 'permission',
      requestId: 'p1',
      toolName: 'Bash',
      input: { command: 'git reset --hard HEAD && rm -rf node_modules' },
      suggestions: [
        { destination: 'session', rules: [{ toolName: 'Bash' }] },
        { destination: 'project', rules: [{ toolName: 'Bash' }] },
      ],
    });

    expect(presentation).toMatchObject({
      canAlwaysAllow: true,
      code: 'git reset --hard HEAD && rm -rf node_modules',
      riskSummary: expect.stringContaining('可能修改系统'),
      summary: {
        title: '高风险授权需要二次确认',
        detail: '先核对命令内容，再点一次确认允许；不确定就拒绝。',
      },
      title: '允许运行这条命令？',
      toolName: 'Bash',
    });
  });

  it('explains Auto asks with the reviewer reason and the readable operation across harness tool names', () => {
    const exec = buildPermissionReviewPresentation({
      kind: 'permission',
      requestId: 'p-ask',
      toolName: 'exec',
      title: 'Allow Codex to run this command?',
      input: { command: 'xcrun simctl delete all', cwd: '/repo' },
      metadata: { autoReviewReason: '这会删除电脑上的所有 iOS 模拟器，你只让我排查键盘问题。' },
    });
    expect(exec).toMatchObject({
      title: '允许运行这条命令？',
      code: 'xcrun simctl delete all\n# cwd: /repo',
      autoReviewReason: '这会删除电脑上的所有 iOS 模拟器，你只让我排查键盘问题。',
    });

    const plugin = buildPermissionReviewPresentation({
      kind: 'permission',
      requestId: 'p-plugin',
      toolName: 'mcp:cindy:ghost_call',
      input: { ghost_id: 'cindy-github', tool: 'call_tool', args: { name: 'get_user', args: { username: 'octo' } } },
    });
    expect(plugin).toMatchObject({ title: '允许使用插件「cindy-github」？', code: 'get_user {"username":"octo"}', autoReviewReason: null });

    expect(buildPermissionReviewPresentation({
      kind: 'permission',
      requestId: 'p-browser',
      toolName: 'mcp:cindy_browser:call_tool',
      input: { name: 'browser', args: { action: 'navigate', url: 'https://x.com/compose/post' } },
    })).toMatchObject({ title: '允许浏览器执行这一步？', code: expect.stringContaining('navigate {"url":"https://x.com/compose/post"}') });

    expect(describePermissionAction('mcp:cindy_browser:call_tool', {
      name: 'browser', args: { action: 'recipe', recipeId: 'post-reply', site: 'x.com', text: 'hello' },
    }).preview).toBe('recipe {"recipeId":"post-reply","site":"x.com","text":"hello"}');
    expect(describePermissionAction('mcp__cindy_orca__create_workers', { n: 1 })).toMatchObject({ kind: 'mcp', subject: 'cindy_orca', preview: 'create_workers {"n":1}' });
    expect(describePermissionAction('mcp:my-server:do_it', {})).toMatchObject({ kind: 'mcp', subject: 'my-server', preview: 'do_it' });
    expect(describePermissionAction('mcp__', {}).kind).toBe('tool');
    const hostile = `mcp:9${'-9'.repeat(50_000)}`;
    const started = Date.now();
    expect(describePermissionAction(hostile, {}).kind).toBe('tool');
    expect(Date.now() - started).toBeLessThan(500);
    expect(describePermissionAction('shell', { command: ['printf', '%s', 'a b', "it's", ''] }).preview)
      .toBe("printf %s 'a b' 'it'\\''s' ''");
    expect(describePermissionAction('exec', { command: 'rm -rf build', cwd: '/repo/app' }).preview)
      .toBe('rm -rf build\n# cwd: /repo/app');
    expect(describePermissionAction('Grep', { pattern: 'AKIA', path: '/Users/me' }).preview).toBe('AKIA \u2192 /Users/me');
    expect(describePermissionAction('grep', { pattern: 'TODO' }).preview).toBe('TODO');
    expect(describePermissionAction('mcp:cindy_browser:call_tool', {
      name: 'browser', args: JSON.stringify({ action: 'recipe', recipeId: 'post-reply' }),
    }).preview).toBe('recipe {"recipeId":"post-reply"}');
    expect(describePermissionAction('mcp:cindy:ghost_call', {
      ghost_id: 'cindy-github', tool: 'call_tool', args: JSON.stringify({ name: 'get_user', args: JSON.stringify({ username: 'octo' }) }),
    }).preview).toBe('get_user {"username":"octo"}');
    expect(describePermissionAction('file_change', { changes: [
      { path: '/repo/a.ts', kind: { type: 'update', move_path: '/repo/b.ts' }, diff: '@@ -1 +1 @@' },
      { path: '/repo/old.ts', kind: { type: 'delete' } },
    ] }).preview).toBe('update /repo/a.ts \u2192 /repo/b.ts\n@@ -1 +1 @@\ndelete /repo/old.ts');

    expect(buildPermissionReviewPresentation({
      kind: 'permission',
      requestId: 'p-down',
      toolName: 'Bash',
      metadata: { autoReviewUnavailable: true, autoReviewReason: 'stale' },
    }).autoReviewReason).toBeNull();
  });

  it.each([
    ['mcp__cindy_scheduler__schedule_delete', { id: 'completed-followup' }, '确认任务操作', '确认任务操作', 'schedule_delete {"id":"completed-followup"}'],
    ['mcp:external-service:call_tool', { name: 'update_item', args: { id: 'item' } }, undefined, '允许使用 external-service?', 'update_item {"id":"item"}'],
  ])('presents %s as an MCP tool without replacing an explicit title', (toolName, input, title, expectedTitle, code) => {
    expect(buildPermissionReviewPresentation({
      kind: 'permission', requestId: 'mcp-confirmation', toolName, input, title,
    })).toMatchObject({ title: expectedTitle, code });
  });

  it('marks auto-review unavailable handoffs so mobile can localize the confirmation copy', () => {
    const presentation = buildPermissionReviewPresentation({
      kind: 'permission',
      requestId: 'p-unavailable',
      toolName: 'Bash',
      description: 'Automatic review could not finish, so this action needs your confirmation.',
      metadata: { autoReviewUnavailable: true, imSourceDescription: '来源：Telegram · 开发群' },
      input: { command: 'npx tsc --noEmit' },
    });

    expect(presentation.autoReviewUnavailable).toBe(true);
    expect(presentation.sourceDescription).toBe('来源：Telegram · 开发群');
    expect(presentation.description).toBe(
      'Automatic review could not finish, so this action needs your confirmation.',
    );
    expect(buildPermissionReviewPresentation({
      kind: 'permission',
      requestId: 'p-plain',
      toolName: 'Bash',
      description: 'Allow this command?',
    }).autoReviewUnavailable).toBe(false);
  });

  it('builds ask question review presentation for mobile answer cards', () => {
    const presentation = buildAskQuestionReviewPresentation({
      currentIndex: 4,
      questions: [{
        header: '测试计划',
        question: 'iOS 视觉回归先覆盖哪一类交互?',
        multiSelect: true,
        options: [
          { label: 'Pending 队列', description: '覆盖当前和后续待处理请求。' },
          { label: '消息渲染' },
        ],
      }],
    });

    expect(presentation).toMatchObject({
      allowsCustomAnswer: true,
      currentIndex: 0,
      currentNumber: 1,
      header: '测试计划',
      multiSelect: true,
      optionCount: 2,
      pageLabel: '1/1',
      summary: {
        title: '第 1/1 个问题',
        detail: '可多选，也可以输入其他回答。',
      },
      title: 'iOS 视觉回归先覆盖哪一类交互?',
      totalCount: 1,
    });

    expect(buildAskQuestionReviewPresentation({ currentIndex: 0, questions: [] })).toMatchObject({
      allowsCustomAnswer: false,
      current: null,
      pageLabel: '0/0',
      summary: {
        title: '没有具体问题',
        detail: '可以提交空回答让电脑端继续。',
      },
    });
  });

  it('builds issue confirm review presentation for mobile confirmation cards', () => {
    expect(buildIssueConfirmReviewPresentation({
      draft: {
        title: 'Mobile fixture issue',
        body: 'Generated by the mock host controls scenario.',
        type: 'bug',
      },
      env: {
        appVersion: '0.0.0-mobile-e2e',
        platform: 'darwin',
        arch: 'arm64',
        osVersion: 'fixture',
        harness: 'Pi',
        modelId: 'claude-sonnet-4-5',
      },
      uiLanguage: 'zh-CN',
    })).toEqual({
      bodyCharCount: 45,
      canSubmit: true,
      envLabel: '0.0.0-mobile-e2e / darwin / arm64 / fixture / Pi / claude-sonnet-4-5 / zh-CN',
      issueTypeLabel: 'Bug',
      summary: {
        title: '草稿完整，可以确认提交',
        detail: '类型: Bug',
      },
      titleCharCount: 20,
    });
  });

  it('flags high-risk shell permission requests for mobile confirmation', () => {
    expect(permissionRiskSummary({
      kind: 'permission',
      requestId: 'p1',
      toolName: 'Bash',
      input: { command: 'pnpm test' },
    })).toBeNull();

    expect(permissionRiskSummary({
      kind: 'permission',
      requestId: 'p2',
      toolName: 'Bash',
      input: { command: 'git reset --hard HEAD && rm -rf node_modules' },
    })).toContain('可能修改系统');

    expect(permissionRiskSummary({
      kind: 'permission',
      requestId: 'p3',
      toolName: 'Read',
      input: { file_path: '/repo/app.ts' },
    })).toBeNull();
  });

  it('serializes permission allow-once, deny, and session scoped suggestions', () => {
    const sessionRule = { destination: 'session', rules: [{ toolName: 'Bash' }] };
    const projectRule = { destination: 'project', rules: [{ toolName: 'Bash' }] };
    const suggestions = sessionScopedPermissionSuggestions([sessionRule, projectRule, null]);

    expect(suggestions).toEqual([sessionRule]);
    expect(buildPermissionDecision('allow')).toMatchObject({
      kind: 'permission',
      behavior: 'allow',
    });
    expect(buildPermissionDecision('deny', { reason: 'User denied' })).toMatchObject({
      kind: 'permission',
      behavior: 'deny',
      reason: 'User denied',
    });
    expect(buildPermissionDecision('allow', { permissionUpdates: suggestions })).toMatchObject({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [sessionRule],
    });
  });

  it('normalizes AskUserQuestion payload and keeps desktop multi-select encoding', () => {
    const questions = normalizeAskQuestions([
      {
        question: '用哪个库?',
        header: '选择',
        multiSelect: true,
        options: [
          { label: 'React Native', description: '原生端', preview: '  const app = true;\n' },
          { label: 'Expo', preview: '   \n  ' },
        ],
      },
      { question: 123 },
    ]);

    expect(questions).toHaveLength(1);
    expect(questions[0].options).toEqual([
      { label: 'React Native', description: '原生端', preview: '  const app = true;\n' },
      { label: 'Expo' },
    ]);
    expect(askQuestionOptions(questions[0])).toEqual(questions[0].options);
    const answer = encodeMultiSelectAnswer(
      questions[0].options ?? [],
      new Set(['Expo']),
      '自定义',
    );
    expect(answer).toBe(JSON.stringify(['Expo', '自定义']));
    expect(selectionFromAnswer(questions[0], answer)).toMatchObject({
      customInput: '自定义',
      showCustomInput: true,
    });
    expect(buildAskUserQuestionDecision({ '用哪个库?': answer })).toEqual({
      kind: 'ask_user_question',
      answers: { '用哪个库?': answer },
    });
  });

  it.each([
    ['蓝色', '浅一点', '["蓝色","浅一点"]'],
    ['蓝色', '', '蓝色'],
    ['', '  浅一点  ', '  浅一点  '],
    ['', '', ''],
  ])('encodes the single-select option and supplement (%j, %j)', (label, supplement, expected) => {
    expect(encodeSingleSelectAnswer(label, supplement)).toBe(expected);
  });

  it('restores the first item as the single selected option and the second as the supplement', () => {
    const question = { question: '选什么颜色？', options: [{ label: '蓝色' }, { label: '绿色' }] };
    expect(selectionFromAnswer(question, '["蓝色","绿色"]', { allowSingleSelectSupplement: true })).toEqual({
      selectedLabels: new Set(['蓝色']),
      customInput: '绿色',
      showCustomInput: true,
    });
  });

  it('keeps a matching single-select pair as literal text by default', () => {
    const question = { question: '选什么颜色？', options: [{ label: '蓝色' }] };
    const answer = '["蓝色","浅一点"]';
    expect(selectionFromAnswer(question, answer)).toEqual({
      selectedLabels: new Set(),
      customInput: answer,
      showCustomInput: true,
    });
  });

  it.each([
    '[先试浅色]',
    '["红色","蓝色"]',
    '["蓝色"]',
    '["蓝色","浅一点","谢谢"]',
    '["其他","浅一点"]',
  ])('keeps an unmatched single-select answer as literal text (%j)', (answer) => {
    const question = { question: '选什么颜色？', options: [{ label: '蓝色' }, { label: '其他' }] };
    expect(selectionFromAnswer(question, answer, { allowSingleSelectSupplement: true })).toEqual({
      selectedLabels: new Set(),
      customInput: answer,
      showCustomInput: true,
    });
  });

  it('prioritizes an exact option label over the single-select supplement format', () => {
    const label = '["蓝色","浅一点"]';
    const question = { question: '选什么颜色？', options: [{ label: '蓝色' }, { label }] };
    expect(selectionFromAnswer(question, label, { allowSingleSelectSupplement: true })).toEqual({
      selectedLabels: new Set([label]),
      customInput: '',
      showCustomInput: false,
    });
  });

  it('flags model-authored free-text answer options but keeps ordinary labels', () => {
    expect(isFreeTextAskOptionLabel('其他（回复说明）')).toBe(true);
    expect(isFreeTextAskOptionLabel('其它（请补充说明）')).toBe(true);
    expect(isFreeTextAskOptionLabel('其他')).toBe(true);
    expect(isFreeTextAskOptionLabel('其他答案')).toBe(true);
    expect(isFreeTextAskOptionLabel('其他选项（请说明）')).toBe(true);
    expect(isFreeTextAskOptionLabel('其他: 请填写')).toBe(true);
    expect(isFreeTextAskOptionLabel('Other')).toBe(true);
    expect(isFreeTextAskOptionLabel('Others')).toBe(true);
    expect(isFreeTextAskOptionLabel('Other (please specify)')).toBe(true);
    expect(isFreeTextAskOptionLabel('Other: please specify')).toBe(true);
    expect(isFreeTextAskOptionLabel('Something else…')).toBe(true);
    expect(isFreeTextAskOptionLabel('その他')).toBe(true);
    expect(isFreeTextAskOptionLabel('기타')).toBe(true);
    expect(isFreeTextAskOptionLabel('其他任务')).toBe(false);
    expect(isFreeTextAskOptionLabel('其他供应商')).toBe(false);
    expect(isFreeTextAskOptionLabel('Other tasks')).toBe(false);
    expect(isFreeTextAskOptionLabel('Other providers')).toBe(false);
    expect(isFreeTextAskOptionLabel('Otherwise')).toBe(false);
    expect(isFreeTextAskOptionLabel('その他の質問')).toBe(false);
    expect(isFreeTextAskOptionLabel('Rearrange layout')).toBe(false);
    expect(isFreeTextAskOptionLabel('')).toBe(false);
    expect(isFreeTextAskOptionLabel('   ')).toBe(false);
    expect(isFreeTextAskOptionLabel('sensor_height 要改（回复说明数值）')).toBe(false);
    expect(isFreeTextAskOptionLabel('以上都不是（请说明）')).toBe(false);
    expect(isFreeTextAskOptionLabel('Specify another provider')).toBe(false);
    expect(isFreeTextAskOptionLabel('Enter your own path')).toBe(false);
    expect(isFreeTextAskOptionLabel('Specify later')).toBe(false);
  });

  it('drops model-authored free-text options while keeping ordinary and described options', () => {
    const options = [
      { label: 'React Native', description: '原生端' },
      { label: '其他（回复说明）' },
      { label: 'Expo' },
      { label: 'Other (please specify)' },
    ];

    expect(visibleAskOptions(options)).toEqual([
      { label: 'React Native', description: '原生端' },
      { label: 'Expo' },
    ]);
    expect(visibleAskOptions([{ label: '其他' }])).toEqual([]);
    expect(visibleAskOptions(undefined)).toEqual([]);
  });

  it('serializes plan review approve and feedback decisions', () => {
    expect(buildPlanReviewDecision(true, '# Plan')).toEqual({
      kind: 'plan_review',
      behavior: 'allow',
      editedPlan: '# Plan',
      reason: undefined,
    });
    expect(buildPlanReviewDecision(false, '# Plan', '补测试')).toEqual({
      kind: 'plan_review',
      behavior: 'deny',
      editedPlan: undefined,
      reason: '补测试',
    });
  });

  it('builds compact plan review evidence for mobile approval surfaces', () => {
    const presentation = buildPlanReviewEvidencePresentation({
      edited: true,
      filePath: '/tmp/xdt-maker-mobile-visual/mobile-v1-plan.md',
      maxOutlineItems: 2,
      plan: [
        '# Mobile Remote Control',
        '先把 iOS 端远程控制流程做成稳定体验。',
        '## Shared Core',
        '- 使用桌面一致的展示模型。',
        '## Visual Tests',
        '- 截图基线必须覆盖 pending。',
      ].join('\n'),
    });

    expect(presentation).toMatchObject({
      compactPath: '.../mobile-v1-plan.md',
      fileName: 'mobile-v1-plan.md',
      filePath: '/tmp/xdt-maker-mobile-visual/mobile-v1-plan.md',
      hasPlanText: true,
      outlineOverflowCount: 1,
      outlineTotalCount: 3,
      summary: {
        title: '已编辑计划，批准后按当前版本执行',
        detail: '3 个章节 · 有计划文件',
      },
    });
    expect(presentation.outlineItems.map((item) => item.title)).toEqual([
      'Mobile Remote Control',
      'Shared Core',
    ]);
  });

  it('matches the desktop pending-interaction priority order', () => {
    const interactions: PendingInteractionLike[] = [
      { request: { kind: 'issue_confirm', requestId: 'issue-1' } },
      { request: { kind: 'ask_user_question', requestId: 'ask-1' } },
      { request: { kind: 'permission', requestId: 'permission-1' } },
      { request: { kind: 'plan_review', requestId: 'plan-1' } },
      { request: { kind: 'plugin_setup', requestId: 'setup-1' } },
      { request: { kind: 'custom', requestId: 'custom-1' } },
    ];

    expect(sortPendingInteractions(interactions).map((item) => item.request.requestId)).toEqual([
      'plan-1',
      'permission-1',
      'ask-1',
      'issue-1',
      'setup-1',
      'custom-1',
    ]);
    expect(selectActivePendingInteraction(interactions)?.request.requestId).toBe('plan-1');
    expect(selectActivePendingInteraction([])).toBeNull();
  });

  it('projects a mobile-friendly pending interaction queue from desktop priority order', () => {
    const interactions: PendingInteractionLike[] = [
      { request: { kind: 'issue_confirm', requestId: 'issue-1' } },
      { request: { kind: 'ask_user_question', requestId: 'ask-1' } },
      { request: { kind: 'permission', requestId: 'permission-1' } },
      { request: { kind: 'plan_review', requestId: 'plan-1' } },
      { request: { kind: 'custom', requestId: 'custom-1' } },
    ];

    expect(buildPendingInteractionQueuePresentation(interactions, { maxVisible: 3 })).toMatchObject({
      countLabel: '5 个',
      hint: '先看计划，必要时反馈修改，确认后电脑端才继续执行。',
      overflowCount: 2,
      title: '需要确认执行计划',
      totalCount: 5,
      items: [
        {
          active: true,
          kind: 'plan_review',
          label: '计划',
          positionLabel: '当前',
          requestId: 'plan-1',
        },
        {
          active: false,
          kind: 'permission',
          label: '授权',
          positionLabel: '接着',
          requestId: 'permission-1',
        },
        {
          active: false,
          kind: 'ask_user_question',
          label: '问题',
          positionLabel: '第 3',
          requestId: 'ask-1',
        },
      ],
    });

    expect(buildPendingInteractionQueuePresentation(interactions, { readOnly: true }).hint)
      .toBe('协同只读模式，仅展示电脑端请求。');
    expect(buildPendingInteractionQueuePresentation([])).toMatchObject({
      active: null,
      countLabel: '当前',
      title: '没有待处理请求',
      totalCount: 0,
    });
  });

  it('extracts plan outline from desktop-supported markdown headings', () => {
    const outline = extractPlanOutline([
      '# 总览',
      '先处理登录和连接。',
      '```ts',
      '## 代码里的假标题',
      '```',
      '## 交互细节 ##',
      '保留桌面端语义。',
      '#### 太深的标题',
      '### 测试',
    ].join('\n'));

    expect(outline).toEqual([
      {
        id: 'plan-heading-1',
        title: '总览',
        level: 1,
        line: 1,
        preview: '先处理登录和连接。',
      },
      {
        id: 'plan-heading-6',
        title: '交互细节',
        level: 2,
        line: 6,
        preview: '保留桌面端语义。',
      },
      {
        id: 'plan-heading-9',
        title: '测试',
        level: 3,
        line: 9,
        preview: '',
      },
    ]);
  });

  it('ignores headings inside tilde fences when extracting plan outline', () => {
    expect(extractPlanOutline([
      '~~~',
      '# fenced',
      '~~~',
      '## Real',
    ].join('\n'))).toEqual([
      {
        id: 'plan-heading-4',
        title: 'Real',
        level: 2,
        line: 4,
        preview: '',
      },
    ]);
  });

  it.each(['Claude Code', 'ACP'])('normalizes issue confirmation for %s and builds bridge-compatible decisions', (harness) => {
    const payload = normalizeIssueConfirm({
      kind: 'issue_confirm',
      requestId: 'i1',
      draft: { title: 'Bug', body: 'Steps', type: 'bug' },
      env: {
        appVersion: '0.1.0',
        platform: 'darwin',
        arch: 'arm64',
        harness,
        modelId: ' custom\nmodel ',
      },
    });

    expect(payload).toMatchObject({
      draft: { title: 'Bug', body: 'Steps', type: 'bug' },
      env: {
        appVersion: '0.1.0',
        platform: 'darwin',
        arch: 'arm64',
        harness,
        modelId: 'custom model',
      },
    });
    expect(buildIssueConfirmDecision(true, payload!.draft, 'zh-CN')).toEqual({
      confirmed: true,
      title: 'Bug',
      body: 'Steps',
      type: 'bug',
      uiLanguage: 'zh-CN',
    });
    expect(buildIssueConfirmDecision(false)).toEqual({ confirmed: false });
  });

  it('only lets remotely resolvable interactions take over the controller composer', () => {
    expect(remoteInteractionHandling({ request: { kind: 'issue_confirm', requestId: 'i1', remoteConfirmSupported: true } })).toBe('resolvable');
    expect(remoteInteractionHandling({ request: { kind: 'permission', requestId: 'p1' } })).toBe('resolvable');
    expect(remoteInteractionHandling({ request: { kind: 'ask_user_question', requestId: 'a1' } })).toBe('resolvable');
    expect(remoteInteractionHandling({ request: { kind: 'plan_review', requestId: 'pl1' } })).toBe('resolvable');
    expect(remoteInteractionHandling({ request: { kind: 'plugin_setup', requestId: 's1', revision: 1 } })).toBe('cancel-only');
    expect(remoteInteractionHandling({
      request: { kind: 'plugin_setup', requestId: 's1', revision: 2, terminal: true },
    })).toBe('desktop-only');
    expect(remoteInteractionHandling({ request: { kind: 'plugin_setup', requestId: 's1' } })).toBe('desktop-only');
    expect(remoteInteractionHandling({ request: { kind: 'plugin_setup', requestId: 's1', revision: 1.5 } })).toBe('desktop-only');
    expect(remoteInteractionHandling({ request: { kind: 'plugin_setup', requestId: 's1', revision: -1 } })).toBe('desktop-only');
    expect(remoteInteractionHandling({ request: { kind: 'plugin_setup', requestId: 's1', revision: 0 } })).toBe('cancel-only');
    expect(remoteInteractionHandling({ request: { kind: 'issue_confirm', requestId: 'i1' } })).toBe('desktop-only');
    expect(remoteInteractionHandling({ request: { kind: 'future_kind', requestId: 'f1' } })).toBe('desktop-only');

    expect(interactionBlocksRemoteComposer({ request: { kind: 'permission', requestId: 'p1' } })).toBe(true);
    expect(interactionBlocksRemoteComposer({ request: { kind: 'plugin_setup', requestId: 's1', revision: 1 } })).toBe(false);
    expect(interactionBlocksRemoteComposer({ request: { kind: 'future_kind', requestId: 'f1' } })).toBe(false);
    expect(interactionBlocksRemoteComposer(null)).toBe(false);
    const feedback = { request: { kind: 'issue_confirm', requestId: 'i1', remoteConfirmSupported: true } };
    expect(remoteInteractionHandling(feedback)).toBe('resolvable');
    expect(pendingInteractionsBlockRemoteComposer([feedback])).toBe(false);
    expect(pendingInteractionsBlockRemoteComposer([feedback,
      { request: { kind: 'permission', requestId: 'p1' } },
    ])).toBe(true);

    const remoteGrant = { request: { kind: 'ghost_grant_confirm', requestId: 'ghost-grant-1', remoteConfirmSupported: true } };
    const legacyGrant = { request: { kind: 'ghost_grant_confirm', requestId: 'desktop-confirm-1' } };
    expect(remoteInteractionHandling(remoteGrant)).toBe('resolvable');
    expect(remoteInteractionHandling(legacyGrant)).toBe('desktop-only');
    expect(interactionBlocksRemoteComposer(remoteGrant)).toBe(false);
    expect(pendingInteractionsBlockRemoteComposer([remoteGrant])).toBe(false);
    expect(pendingInteractionsBlockRemoteComposer([remoteGrant,
      { request: { kind: 'permission', requestId: 'p1' } },
    ])).toBe(true);
  });

  it('lets the controller answer 代输入 without taking over its composer', () => {
    const live = { request: { kind: 'input_handoff', requestId: 'h1', revision: 3 } };
    const ended = { request: { kind: 'input_handoff', requestId: 'h1', revision: 4, terminal: true } };
    expect(remoteInteractionHandling(live)).toBe('resolvable');
    expect(remoteInteractionHandling(ended)).toBe('desktop-only');
    expect(interactionBlocksRemoteComposer(live)).toBe(false);
    expect(pendingInteractionsBlockRemoteComposer([live])).toBe(false);
    expect(sortPendingInteractions([
      live,
      { request: { kind: 'permission', requestId: 'p1' } },
    ]).map((item) => item.request.requestId)).toEqual(['p1', 'h1']);
  });

  it('keys composer blocking off the whole pending set, not the card being viewed', () => {
    expect(pendingInteractionsBlockRemoteComposer([
      { request: { kind: 'plugin_setup', requestId: 's1', revision: 1 } },
      { request: { kind: 'permission', requestId: 'p1' } },
    ])).toBe(true);

    expect(pendingInteractionsBlockRemoteComposer([
      { request: { kind: 'plugin_setup', requestId: 's1', revision: 1 } },
      { request: { kind: 'issue_confirm', requestId: 'i1' } },
      { request: { kind: 'future_kind', requestId: 'f1' } },
    ])).toBe(false);

    expect(pendingInteractionsBlockRemoteComposer([])).toBe(false);
  });

  it('builds a revision-pinned plugin setup cancel decision and a readable remote summary', () => {
    expect(buildPluginSetupCancelDecision({
      kind: 'plugin_setup',
      requestId: 's1',
      revision: 3,
    })).toEqual({ kind: 'plugin_setup', action: 'cancel', expectedRevision: 3 });

    expect(buildPluginSetupCancelDecision({ kind: 'plugin_setup', requestId: 's1' })).toBeNull();
    expect(buildPluginSetupCancelDecision({ kind: 'plugin_setup', requestId: 's1', revision: 1.5 })).toBeNull();
    expect(buildPluginSetupCancelDecision({ kind: 'plugin_setup', requestId: 's1', revision: -1 })).toBeNull();
    expect(buildPluginSetupCancelDecision({ kind: 'permission', requestId: 'p1', revision: 1 })).toBeNull();

  });

  it('projects a full read-only plugin setup status card for controllers', () => {
    const presentation = buildRemotePluginSetupPresentation({
      kind: 'plugin_setup',
      requestId: 's1',
      revision: 2,
      ghost: {
        id: 'cindy-web-search',
        name: ' Cindy Web Search ',
        iconDataUrl: 'data:image/png;base64,AAAA',
      },
      intro: ' 需要一个搜索 API key ',
      steps: [
        {
          id: 'brave',
          groupId: 'search-key',
          groupMode: 'any_of',
          title: ' Brave key ',
          description: ' 用 Brave 的搜索 API ',
          phase: 'failed',
          errorCode: 'SAVE_FAILED',
          action: {
            id: 'inline:opaque',
            kind: 'inline_form',
            form: { fields: [{ id: 'value', type: 'secret', label: ' Brave API key ' }] },
          },
        },
        {
          id: 'tavily',
          groupId: 'search-key',
          groupMode: 'any_of',
          title: 'Tavily key',
          phase: 'pending',
          action: { id: 'oauth:opaque', kind: 'oauth_connect' },
        },
        {
          id: 'model',
          groupId: 'model',
          groupMode: 'any_of',
          title: '连接模型服务',
          phase: 'satisfied',
        },
      ],
    });

    expect(presentation).toEqual({
      ghostName: 'Cindy Web Search',
      iconDataUrl: 'data:image/png;base64,AAAA',
      intro: '需要一个搜索 API key',
      satisfiedCount: 1,
      stepCount: 3,
      terminal: false,
      groups: [
        {
          id: 'search-key',
          anyOf: true,
          steps: [
            {
              id: 'brave',
              title: 'Brave key',
              description: '用 Brave 的搜索 API',
              phase: 'failed',
              errorCode: 'SAVE_FAILED',
              actionKind: 'inline_form',
              inlineFieldLabel: 'Brave API key',
            },
            {
              id: 'tavily',
              title: 'Tavily key',
              description: null,
              phase: 'pending',
              errorCode: null,
              actionKind: 'oauth_connect',
              inlineFieldLabel: null,
            },
          ],
        },
        {
          id: 'model',
          anyOf: false,
          steps: [{
            id: 'model',
            title: '连接模型服务',
            description: null,
            phase: 'satisfied',
            errorCode: null,
            actionKind: null,
            inlineFieldLabel: null,
          }],
        },
      ],
    });
  });

  it.each([
    'AUTH_NETWORK',
    'AUTH_SERVICE_UNAVAILABLE',
  ] as const)('preserves remote OAuth setup error %s', (errorCode) => {
    const presentation = buildRemotePluginSetupPresentation({
      kind: 'plugin_setup',
      requestId: 's1',
      steps: [{ id: 'oauth', title: 'OAuth', phase: 'failed', errorCode }],
    });

    expect(presentation.groups[0]?.steps[0]?.errorCode).toBe(errorCode);
  });

  it('collapses unknown plugin setup enums instead of passing them through to copy lookups', () => {
    const presentation = buildRemotePluginSetupPresentation({
      kind: 'plugin_setup',
      requestId: 's1',
      revision: 1,
      terminal: true,
      steps: [
        { id: 'a', title: 'A', phase: 'teleporting', errorCode: 'NOT_A_CODE', action: { id: 'x', kind: 'mind_control' } },
        { id: 'b', title: '   ' },
        'not-a-step',
      ],
    });

    expect(presentation.terminal).toBe(true);
    expect(presentation.stepCount).toBe(1);
    expect(presentation.groups).toEqual([{
      id: 'ungrouped-0',
      anyOf: false,
      steps: [{
        id: 'a',
        title: 'A',
        description: null,
        phase: null,
        errorCode: null,
        actionKind: null,
        inlineFieldLabel: null,
      }],
    }]);

    expect(buildRemotePluginSetupPresentation({
      kind: 'plugin_setup',
      requestId: 's1',
      ghost: { id: 'g', name: 'G', iconDataUrl: 'https://example.com/icon.png' },
    }).iconDataUrl).toBeNull();

    const duplicated = buildRemotePluginSetupPresentation({
      kind: 'plugin_setup',
      requestId: 's1',
      steps: [
        { id: 'same', title: '第一步' },
        { id: 'same', title: '第二步' },
      ],
    });
    expect(duplicated.groups.map((g) => g.id)).toEqual(['ungrouped-0', 'ungrouped-1']);
    expect(duplicated.groups.map((g) => g.steps.length)).toEqual([1, 1]);

    const collided = buildRemotePluginSetupPresentation({
      kind: 'plugin_setup',
      requestId: 's1',
      steps: [
        { id: 'a', title: '无组步骤' },
        { id: 'b', title: '真实组步骤', groupId: 'ungrouped-0', groupMode: 'any_of' },
      ],
    });
    expect(collided.groups.map((g) => g.steps.map((s) => s.title))).toEqual([['无组步骤'], ['真实组步骤']]);
    expect(collided.groups.map((g) => g.id)).toEqual(['ungrouped-0', 'ungrouped-0-2']);
    expect(collided.groups.map((g) => g.anyOf)).toEqual([false, false]);

    expect(buildRemotePluginSetupPresentation({
      kind: 'permission',
      requestId: 'p1',
      ghost: { id: 'x', name: 'Not a plugin setup' },
      intro: 'nope',
      steps: [{ id: 's', title: 'nope' }],
    })).toEqual({
      ghostName: null,
      iconDataUrl: null,
      intro: null,
      groups: [],
      satisfiedCount: 0,
      stepCount: 0,
      terminal: false,
    });
  });

  it('parses colon-bearing async requestIds and places answered async questions after their replies', () => {
    expect(answeredAsyncQuestionRequestId('question-reply:answered:async-question:abc-1:0:deadbeef')).toBe('async-question:abc-1:0');
    expect(answeredAsyncQuestionRequestId('question-reply:answered:q1:digest')).toBe('q1');
    expect(answeredAsyncQuestionRequestId('question-reply:q1:digest')).toBeNull();
    expect(answeredAsyncQuestionRequestId('user-1')).toBeNull();

    type Row = { id: string; role: 'user' | 'ask' | 'assistant'; reqId?: string; optimisticTail?: boolean };
    const rows: Row[] = [
      { id: 'u1', role: 'user' },
      { id: 'ask-async', role: 'ask', reqId: 'async-question:abc-1:0' },
      { id: 'ask-sync', role: 'ask', reqId: 'sync-1' },
      { id: 'proposal', role: 'assistant' },
      { id: 'question-reply:answered:async-question:abc-1:0:deadbeef', role: 'user' },
      { id: 'final', role: 'assistant' },
    ];
    const placed = placeAnsweredAsyncQuestionsAtReplies(rows, (row) => {
      if (row.role === 'ask' && row.reqId) return { kind: 'answered-ask', requestId: row.reqId, optimisticTail: row.optimisticTail };
      if (row.role === 'user') {
        const reqId = answeredAsyncQuestionRequestId(row.id);
        return reqId ? { kind: 'answer-reply', requestId: reqId } : null;
      }
      return null;
    });
    expect(placed.map((row) => row.id)).toEqual([
      'u1',
      'ask-sync',
      'proposal',
      'question-reply:answered:async-question:abc-1:0:deadbeef',
      'ask-async',
      'final',
    ]);
  });

  it('classifies answered, partial, skipped, unanswered, withdrawn, and collaborator states accurately', () => {
    const fourQuestions = [
      { id: 'q1', question: 'Q1?' },
      { id: 'q2', question: 'Q2?' },
      { id: 'q3', question: 'Q3?' },
      { id: 'q4', question: 'Q4?' },
    ];
    const partial = classifyAskUserCard({
      status: 'answered',
      questions: fourQuestions,
      answers: { q1: 'A' },
      answeredBy: { kind: 'shared_member', displayName: 'Alice' },
    });
    expect(partial.kind).toBe('partial');
    expect(partial.answeredCount).toBe(1);
    expect(partial.unansweredCount).toBe(3);
    expect(partial.skippedCount).toBe(0);
    expect(partial.canFollowUp).toBe(true);
    expect(partial.answeredBy).toEqual({ kind: 'shared_member', displayName: 'Alice' });
    expect(partial.items.map((item) => item.status)).toEqual([
      'answered',
      'unanswered',
      'unanswered',
      'unanswered',
    ]);
    expect(partial.unansweredQuestions.map((q) => q.id)).toEqual(['q2', 'q3', 'q4']);

    const explicitSkip = classifyAskUserCard({
      status: 'answered',
      questions: fourQuestions.slice(0, 2),
      answers: { q1: 'A' },
      skippedKeys: ['q2'],
    });
    expect(explicitSkip.kind).toBe('answered');
    expect(explicitSkip.items.map((item) => item.status)).toEqual(['answered', 'skipped']);
    expect(explicitSkip.canFollowUp).toBe(false);

    const legacySkip = classifyAskUserCard({
      status: 'answered',
      questions: [{ question: 'Deploy?' }, { question: 'Notify?' }],
      answers: { 'Deploy?': 'yes', 'Notify?': '' },
    });
    expect(legacySkip.kind).toBe('answered');
    expect(legacySkip.items.map((item) => item.status)).toEqual(['answered', 'skipped']);

    const emptyClose = classifyAskUserCard({
      status: 'answered',
      questions: [{ question: 'Pick one?' }],
      answers: {},
    });
    expect(emptyClose.kind).toBe('unanswered');
    expect(emptyClose.items[0]?.status).toBe('unanswered');
    expect(emptyClose.canFollowUp).toBe(true);

    const withdrawn = classifyAskUserCard({
      status: 'cancelled',
      questions: [{ question: 'Logged in?' }],
      withdrawalReason: 'Already verified in logs',
    });
    expect(withdrawn.kind).toBe('withdrawn');
    expect(withdrawn.items[0]?.status).toBe('withdrawn');
    expect(withdrawn.canFollowUp).toBe(false);
  });

  it('preserves option preview, stamps verified responders, indexes follow-ups, and resolves lightweight context jump targets', () => {
    const normalized = normalizeAskQuestions([
      {
        question: 'Select layout',
        options: [{ label: 'A', preview: '  +---+\n  | A |\n  +---+' }],
      },
    ]);
    expect(normalized[0]?.options?.[0]?.preview).toBe('  +---+\n  | A |\n  +---+');

    const stamped = normalizeAndStampAskUserDecision(
      {
        kind: 'ask_user_question',
        answers: { q1: 'A' },
        answeredBy: { kind: 'owner', displayName: 'Spoof' },
      },
      { sharedTaskAuthor: { memberId: 'mem-1', displayName: 'Fico' } },
    );
    expect(stamped.answeredBy).toEqual({ kind: 'shared_member', memberId: 'mem-1', displayName: 'Fico' });
    expect(stamped.dismissed).toBeUndefined();

    const emptyClose = normalizeAndStampAskUserDecision(
      { kind: 'ask_user_question', answers: {} },
      { isVerifiedOwner: true },
    );
    expect(emptyClose.dismissed).toBe(true);
    expect(emptyClose.answeredBy).toBeUndefined();

    expect(parseAskUserFollowUpClientId('question-reply:followup:async-question:abc-123:0:deadbeef')).toBe(
      'async-question:abc-123:0',
    );
    expect(parseAskUserFollowUpClientId('question-reply:followup:history:deadbeef')).toBeNull();

    const followUps = buildAskUserFollowUpIndex(
      [{ role: 'user', clientId: 'question-reply:followup:async-question:abc:0:1111' }],
      ['question-reply:followup:async-question:abc:1:2222', 'question-reply:followup:history:3333'],
    );
    expect(followUps.get('async-question:abc:0')).toEqual({
      status: 'sent',
      clientId: 'question-reply:followup:async-question:abc:0:1111',
    });
    expect(followUps.get('async-question:abc:1')).toEqual({
      status: 'sending',
      clientId: 'question-reply:followup:async-question:abc:1:2222',
    });
    expect(followUps.has('history')).toBe(false);

    const blobA = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';
    const timeline = [
      { clientId: 'u-1', role: 'user' },
      { clientId: 'tu-old', role: 'tool_use', toolUseId: 'call-old' },
      { clientId: 'tr-old', role: 'tool_result', toolUseId: 'call-old', hasImage: true, imageRefs: ['old-cover.png'] },
      { clientId: 'u-2', role: 'user' },
      { clientId: 'asst-text', role: 'assistant', text: 'Let us pick a database.' },
      { clientId: 'ask-text', role: 'ask_user', askUserRequestId: 'req-text' },
      { clientId: 'u-3', role: 'user' },
      { clientId: 'tu-new', role: 'tool_use', toolUseId: 'call-new' },
      { clientId: 'tr-new', role: 'tool_result', toolUseId: 'call-new', hasImage: true, imageRefs: [blobA] },
      { clientId: 'ask-img', role: 'ask_user', askUserRequestId: 'req-img' },
      { clientId: 'u-4', role: 'user' },
    ];

    expect(
      findAskQuestionContextTarget(timeline, {
        messageClientId: 'ask-text',
        requestId: 'req-text',
        questions: [{ question: 'Pick a database', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }],
        isPending: false,
      }),
    ).toBeNull();

    expect(
      findAskQuestionContextTarget(timeline, {
        messageClientId: 'ask-text',
        requestId: 'req-text',
        questions: [{ question: 'Pick a database' }],
        isPending: true,
      }),
    ).toEqual({ clientId: 'asst-text', kind: 'context' });

    expect(
      findAskQuestionContextTarget(timeline, {
        messageClientId: 'ask-img',
        requestId: 'req-img',
        questions: [{ question: 'Which cover do you prefer?' }],
        isPending: true,
      }),
    ).toEqual({ clientId: 'tu-new', kind: 'image' });

    expect(
      findAskQuestionContextTarget(timeline, {
        messageClientId: 'ask-text',
        requestId: 'req-text',
        questions: [{ question: 'Should we reuse old-cover.png?' }],
        isPending: false,
      }),
    ).toEqual({ clientId: 'tu-old', kind: 'image' });
  });

  it.each([
    ['plain', '![](https://example.test/preview)'],
    ['parentheses', '![](https://example.test/preview(v2))'],
    ['angle brackets', '![](<https://example.test/preview (v2)>)'],
    ['multiline label', '![first\nsecond](https://example.test/preview)'],
    ['after an incomplete destination', '![unfinished](\n![](https://example.test/preview)'],
  ])('resolves Markdown image context: %s', (_, markdown) => {
    const assistant = { role: 'assistant', clientId: 'preview', text: markdown };
    const question = { role: 'ask_user', clientId: 'ask' };
    const target = { clientId: 'preview', kind: 'image' };

    expect(findAskQuestionContextTarget([assistant, question], {
      messageClientId: 'ask',
    })).toEqual(target);
    expect(findAskQuestionContextTarget([assistant, { role: 'user' }, question], {
      messageClientId: 'ask',
      questions: [{ question: markdown }],
    })).toEqual(target);
  });

  it('respects allowPendingAnchorTarget and excludes empty assistants and hidden synthetic users', () => {
    const timelineSameTurnAfter: AskQuestionContextMessage[] = [
      { clientId: 'u-1', role: 'user' },
      { clientId: 'asst-empty', role: 'assistant', text: '   ' },
      { clientId: 'ask-pending', role: 'ask_user', askUserRequestId: 'req-1' },
      { clientId: 'asst-after', role: 'assistant', text: 'Continued in the same turn' },
      { clientId: 'u-2', role: 'user' },
    ];
    expect(
      findAskQuestionContextTarget(timelineSameTurnAfter, {
        persistId: 'ask-pending',
        requestId: 'req-1',
        isPending: true,
      }),
    ).toEqual({ clientId: 'ask-pending', kind: 'context' });
    expect(
      findAskQuestionContextTarget(timelineSameTurnAfter, {
        persistId: 'ask-pending',
        requestId: 'req-1',
        isPending: true,
        allowPendingAnchorTarget: false,
      }),
    ).toEqual({ clientId: 'asst-after', kind: 'context' });

    const timelineTurnUserFallback: AskQuestionContextMessage[] = [
      { clientId: 'u-1', role: 'user' },
      { clientId: 'asst-empty', role: 'assistant', text: '' },
      { clientId: 'ask-pending', role: 'ask_user', askUserRequestId: 'req-2' },
      { clientId: 'u-2', role: 'user' },
      { clientId: 'asst-next-turn', role: 'assistant', text: 'Reply to turn 2' },
    ];
    expect(
      findAskQuestionContextTarget(timelineTurnUserFallback, {
        persistId: 'ask-pending',
        requestId: 'req-2',
        isPending: true,
        allowPendingAnchorTarget: false,
      }),
    ).toEqual({ clientId: 'u-1', kind: 'context' });

    const timelineSyntheticTriggerTurn: AskQuestionContextMessage[] = [
      { clientId: 'u-prev', role: 'user' },
      { clientId: 'asst-prev', role: 'assistant', text: 'Previous turn reply' },
      { clientId: 'u-synth', role: 'user', isSyntheticTrigger: true },
      { clientId: 'tu-1', role: 'tool_use', toolUseId: 'call-1' },
      { clientId: 'ask-synth', role: 'ask_user', askUserRequestId: 'req-synth' },
      { clientId: 'u-next', role: 'user' },
      { clientId: 'asst-next', role: 'assistant', text: 'Later turn reply' },
    ];
    expect(
      findAskQuestionContextTarget(timelineSyntheticTriggerTurn, {
        persistId: 'ask-synth',
        requestId: 'req-synth',
        isPending: true,
        allowPendingAnchorTarget: false,
      }),
    ).toEqual({ clientId: 'tu-1', kind: 'context' });

    const timelineSyntheticTriggerWithoutTool: AskQuestionContextMessage[] = [
      { clientId: 'u-synth-text', role: 'user', text: '[UI_ACTION_TRIGGER] continue' },
      { clientId: 'ask-synth-empty', role: 'ask_user', askUserRequestId: 'req-synth-empty' },
      { clientId: 'u-next', role: 'user' },
    ];
    expect(
      findAskQuestionContextTarget(timelineSyntheticTriggerWithoutTool, {
        persistId: 'ask-synth-empty',
        requestId: 'req-synth-empty',
        isPending: true,
        allowPendingAnchorTarget: false,
      }),
    ).toBeNull();

    const timelineOnlyHiddenSyntheticAfter: AskQuestionContextMessage[] = [
      { clientId: 'u-1', role: 'user' },
      { clientId: 'asst-1', role: 'assistant', text: 'Draft before question' },
      { clientId: 'ask-quiet', role: 'ask_user', askUserRequestId: 'req-quiet' },
      { clientId: 'u-synth-after', role: 'user', isSyntheticTrigger: true },
    ];
    expect(
      findAskQuestionContextTarget(timelineOnlyHiddenSyntheticAfter, {
        persistId: 'ask-quiet',
        requestId: 'req-quiet',
        isPending: true,
        allowPendingAnchorTarget: false,
      }),
    ).toBeNull();

    const timelineImageOnlyAssistant: AskQuestionContextMessage[] = [
      { clientId: 'u-1', role: 'user' },
      { clientId: 'asst-img', role: 'assistant', text: '', hasImage: true, imageRefs: ['cindy-media://blobs/a.png'] },
      { clientId: 'ask-pending', role: 'ask_user', askUserRequestId: 'req-3' },
      { clientId: 'asst-later', role: 'assistant', text: 'Later text' },
    ];
    expect(
      findAskQuestionContextTarget(timelineImageOnlyAssistant, {
        persistId: 'ask-pending',
        requestId: 'req-3',
        isPending: true,
        allowPendingAnchorTarget: false,
      }),
    ).toEqual({ clientId: 'asst-img', kind: 'image' });
  });

  it('defers unloaded older pending ask_user lookups to around-anchor resolution and resolves with assumeNewerMessages', () => {
    const tailPageOnly: AskQuestionContextMessage[] = [
      { clientId: 'u-recent', role: 'user' },
      { clientId: 'asst-recent', role: 'assistant', text: 'Recent reply' },
    ];
    expect(
      findAskQuestionContextTarget(tailPageOnly, {
        persistId: 'ask-old',
        requestId: 'req-old',
        isPending: true,
        hasUnloadedOlderHistory: false,
        allowPendingAnchorTarget: false,
      }),
    ).toBeNull();
    expect(
      findAskQuestionContextTarget(tailPageOnly, {
        persistId: 'ask-old',
        requestId: 'req-old',
        isPending: true,
        hasUnloadedOlderHistory: true,
        allowPendingAnchorTarget: false,
      }),
    ).toEqual({ clientId: 'ask-old', kind: 'context', resolveAroundAnchor: true });

    const boundaryPage: AskQuestionContextMessage[] = [
      { clientId: 'ask-boundary', role: 'ask_user', askUserRequestId: 'req-boundary' },
      { clientId: 'u-later', role: 'user' },
      { clientId: 'asst-later', role: 'assistant', text: 'Later reply' },
    ];
    expect(
      findAskQuestionContextTarget(boundaryPage, {
        persistId: 'ask-boundary',
        requestId: 'req-boundary',
        isPending: true,
        hasUnloadedOlderHistory: true,
        allowPendingAnchorTarget: false,
      }),
    ).toEqual({ clientId: 'ask-boundary', kind: 'context', resolveAroundAnchor: true });

    const aroundSlice: AskQuestionContextMessage[] = [
      { clientId: 'u-old', role: 'user' },
      { clientId: 'asst-old', role: 'assistant', text: 'Original draft before question' },
      { clientId: 'ask-old', role: 'ask_user', askUserRequestId: 'req-old' },
    ];
    expect(
      findAskQuestionContextTarget(aroundSlice, {
        persistId: 'ask-old',
        requestId: 'req-old',
        isPending: true,
        assumeNewerMessages: true,
        allowPendingAnchorTarget: false,
      }),
    ).toEqual({ clientId: 'asst-old', kind: 'context' });
  });

  it('matches only exact Forge plugin install always-allow suggestions and excludes them from session suggestions', () => {
    expect(hasPluginInstallAlwaysAllowForge([PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE])).toBe(true);
    expect(isPluginInstallAlwaysAllowForge([PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE])).toBe(true);
    expect(sessionScopedPermissionSuggestions([PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE])).toEqual([]);
    expect(isPluginInstallAlwaysAllowForge([{ ...PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE, extra: true }])).toBe(false);
    expect(isPluginInstallAlwaysAllowForge([{ ...PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE, destination: 'session' }])).toBe(false);
    expect(isPluginInstallAlwaysAllowForge([PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE, PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE])).toBe(false);
    expect(hasPluginInstallAlwaysAllowForge([{ type: 'pluginInstallAlwaysAllowForge', destination: 'session' }])).toBe(false);
  });

  it('includes remote device name in ghost_call permission summary and title while keeping local calls unchanged', () => {
    const remoteAction = describePermissionAction('mcp:cindy:ghost_call', {
      ghost_id: 'feishu',
      device: 'dev-work',
      tool: 'read_messages',
      args: { limit: 5 },
    });
    expect(remoteAction).toMatchObject({ kind: 'plugin', subject: 'feishu', device: 'dev-work' });

    const localAction = describePermissionAction('mcp:cindy:ghost_call', {
      ghost_id: 'feishu',
      device: 'local',
      tool: 'read_messages',
    });
    expect(localAction.device).toBeUndefined();

    expect(permissionTitle(
      { toolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'feishu', device: 'dev-work', tool: 'read_messages' } },
      { resolveDeviceName: (id) => (id === 'dev-work' ? '公司电脑' : undefined) },
    )).toBe('允许在「公司电脑」上使用插件「feishu」？');

    expect(permissionTitle(
      { toolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'feishu', device: 'dev-unknown', tool: 'read_messages' } },
    )).toBe('允许在「dev-unknown」上使用插件「feishu」？');

    const codexRemote = describePermissionAction('cindy', {
      serverName: 'cindy',
      toolName: 'ghost_call',
      toolParams: { device: 'dev-work', ghost_id: 'feishu', tool: 'read_messages', args: { limit: 5 } },
    });
    expect(codexRemote).toEqual({
      kind: 'plugin',
      subject: 'feishu',
      device: 'dev-work',
      preview: 'read_messages {"limit":5}',
    });
    expect(permissionTitle(
      {
        toolName: 'mcp:cindy',
        input: {
          serverName: 'cindy',
          toolName: 'ghost_call',
          toolParams: { device: 'dev-work', ghost_id: 'feishu', tool: 'read_messages' },
        },
      },
      { resolveDeviceName: (id) => (id === 'dev-work' ? '公司电脑' : undefined) },
    )).toBe('允许在「公司电脑」上使用插件「feishu」？');

    expect(describePermissionAction('mcp__other__run', {
      serverName: 'cindy',
      toolName: 'ghost_call',
      toolParams: { device: 'dev-work', ghost_id: 'feishu', tool: 'read_messages' },
    })).toMatchObject({ kind: 'mcp', subject: 'other' });
  });

  it('unwraps strict Codex Cindy call_tool envelopes for plugin and MCP permission summaries', () => {
    const wrappedGhost = describePermissionAction('mcp:cindy', {
      serverName: 'cindy',
      toolName: 'call_tool',
      toolParams: {
        name: 'ghost_call',
        args: { ghost_id: 'feishu', device: 'dev-work', tool: 'read_messages', args: { limit: 5 } },
      },
    });
    expect(wrappedGhost).toEqual({ kind: 'plugin', subject: 'feishu', device: 'dev-work', preview: 'read_messages {"limit":5}' });
    expect(permissionTitle({ toolName: 'mcp:cindy', input: { serverName: 'cindy', toolName: 'call_tool', toolParams: { name: 'ghost_call', args: { ghost_id: 'feishu', device: 'dev-work' } } } })).toContain('dev-work');

    expect(describePermissionAction('mcp:cindy', {
      serverName: 'cindy', toolName: 'call_tool', toolParams: { name: 'ghost_market_install', args: { slug: 'demo' } },
    })).toEqual({ kind: 'mcp', subject: 'cindy', preview: 'ghost_market_install {"slug":"demo"}' });
    expect(describePermissionAction('mcp:cindy:call_tool', { name: 'deliver_files', args: { path: '/tmp/a' } })).toMatchObject({ kind: 'mcp', subject: 'cindy' });
    expect(describePermissionAction('mcp__cindy__call_tool', { name: 'media', args: {} })).toEqual({ kind: 'mcp', subject: 'cindy', preview: 'media' });

    const longBody = 'x'.repeat(600);
    const stringifiedRemoteInput = {
      serverName: 'cindy',
      toolName: 'call_tool',
      toolParams: {
        name: 'ghost_call',
        args: JSON.stringify({ ghost_id: 'demo', tool: 'send', args: { body: longBody }, device: 'other-mac' }),
      },
    };
    expect(describePermissionAction('mcp:cindy', stringifiedRemoteInput)).toMatchObject({
      kind: 'plugin',
      subject: 'demo',
      device: 'other-mac',
    });
    const remoteTitle = permissionTitle({ toolName: 'mcp:cindy', input: stringifiedRemoteInput });
    expect(remoteTitle).toContain('demo');
    expect(remoteTitle).toContain('other-mac');
    expect(describePermissionAction('mcp:cindy:call_tool', {
      name: 'ghost_list',
      args: null,
    })).toEqual({ kind: 'mcp', subject: 'cindy', preview: 'ghost_list' });
  });

  it('does not unwrap malformed Cindy call_tool envelopes', () => {
    for (const input of [
      { name: 'ghost_call', args: {}, extra: true },
      { name: ' ghost_call', args: {} },
      { name: 'call_tool', args: {} },
      { name: 'list_tools', args: {} },
      { name: 'ghost_start_demo', args: {} },
      { name: 'deliver_files', args: [] },
      { name: 'ghost_call', args: '{bad-json' },
      { name: 'ghost_call', args: '[]' },
      { name: 'ghost_call', args: '123' },
      { name: 'ghost_call', args: 'null' },
    ]) {
      expect(describePermissionAction('mcp:cindy:call_tool', input)).toEqual({ kind: 'mcp', subject: 'cindy', preview: `call_tool ${JSON.stringify(input)}` });
    }
  });

  it('unwraps strict cindy_orca call_tool envelopes and keeps malformed payloads raw', () => {
    expect(describePermissionAction('mcp:cindy_orca', {
      serverName: 'cindy_orca',
      toolName: 'call_tool',
      toolParams: { name: 'send_to_worker', args: { target_session_id: 'w-1', message: 'hi' } },
    })).toEqual({ kind: 'mcp', subject: 'cindy_orca', preview: 'send_to_worker {"target_session_id":"w-1","message":"hi"}' });
    expect(describePermissionAction('mcp__cindy_orca__call_tool', { name: 'list_workers', args: {} })).toEqual({
      kind: 'mcp',
      subject: 'cindy_orca',
      preview: 'list_workers',
    });
    for (const input of [
      { name: 'list_workers', args: {}, extra: true },
      { name: ' list_workers', args: {} },
      { name: 'call_tool', args: {} },
      { name: 'list_tools', args: {} },
      { name: 'create_workers', args: [] },
      { name: 'send_to_worker', args: JSON.stringify({ target_session_id: 'w-1' }) },
      { name: 'list_workers', args: null },
    ]) {
      expect(describePermissionAction('mcp:cindy_orca:call_tool', input)).toEqual({
        kind: 'mcp',
        subject: 'cindy_orca',
        preview: `call_tool ${JSON.stringify(input)}`,
      });
    }
  });

  it.each([
    ['Bash', { command: 'npm test' }, 'command', 'npm test'],
    ['bash', { command: 'npm test', cwd: '/repo' }, 'command', 'npm test\n# cwd: /repo'],
    ['Read', { file_path: '/repo/a.ts' }, 'file-read', '/repo/a.ts'],
    ['grep', { pattern: 'TODO', path: '/repo' }, 'file-read', 'TODO \u2192 /repo'],
    ['write', { path: '/repo/a.ts', content: 'x' }, 'file-write', '/repo/a.ts'],
    ['file_change', { changes: [{ path: '/repo/a.ts', kind: { type: 'delete' } }] }, 'file-write', 'delete /repo/a.ts'],
  ])('keeps the %s permission summary tied to the tool itself', (toolName, input, kind, preview) => {
    expect(describePermissionAction(toolName, input)).toMatchObject({ kind, preview });
    for (const extra of [{ name: 'browser' }, { name: 'browser', args: { action: 'status' } }, { name: 'other', args: '{}' }]) {
      expect(describePermissionAction(toolName, { ...input, ...extra })).toEqual(describePermissionAction(toolName, input));
    }
  });

  it.each([
    ['mcp__db__run', { sql: 'select 1', name: 'browser' }, { kind: 'mcp', subject: 'db', preview: 'run {"sql":"select 1","name":"browser"}' }],
    ['mcp__db__call_tool', { name: 'query', args: {}, sql: 'select 1' }, { kind: 'mcp', subject: 'db', preview: 'call_tool {"name":"query","args":{},"sql":"select 1"}' }],
    ['mcp__db__call_tool', { name: 'query', args: 'select 1' }, { kind: 'mcp', subject: 'db', preview: 'call_tool {"name":"query","args":"select 1"}' }],
    ['mcp__db__ghost_call', { ghost_id: 'notes', sql: 'select 1' }, { kind: 'mcp', subject: 'db', preview: 'ghost_call {"ghost_id":"notes","sql":"select 1"}' }],
    ['mcp__cindy_browser__call_tool', { name: 'browser', args: { action: 'status' }, extra: 1 }, { kind: 'browser', preview: JSON.stringify({ name: 'browser', args: { action: 'status' }, extra: 1 }, null, 2) }],
    ['mcp__browser_kit__run', { name: 'browser', script: 'step' }, { kind: 'browser', preview: JSON.stringify({ name: 'browser', script: 'step' }, null, 2) }],
    ['mcp__cindy__ghost_call', { ghost_id: 'notes', tool: 'call_tool', args: { name: 'add', args: {}, body: 'text' } },
      { kind: 'plugin', subject: 'notes', preview: 'call_tool {"name":"add","args":{},"body":"text"}' }],
    ['Run browser tests', { command: 'npm test' }, { kind: 'tool', preview: '{\n  "command": "npm test"\n}' }],
  ])('shows every argument of %s that is not part of a plain forwarded call', (toolName, input, expected) => {
    expect(describePermissionAction(toolName, input)).toEqual(expected);
  });

  it.each(['ghost_call', 'mcp__cindy__ghost_call', 'mcp:cindy:ghost_call', 'mcp__cindy_ghosts__ghost_call', 'mcp:cindy_ghosts:ghost_call', 'mcp_cindy_ghost_call', 'cindy___ghost_call'])(
    'recognizes %s as a Cindy plugin call', (toolName) => {
      expect(describePermissionAction(toolName, { ghost_id: 'notes', device: 'dev-work', tool: 'add', args: { body: 'text' } }))
        .toEqual({ kind: 'plugin', subject: 'notes', device: 'dev-work', preview: 'add {"body":"text"}' });
    },
  );

  it('keeps forwarded browser calls as browser steps', () => {
    for (const toolName of ['mcp:cindy_browser:call_tool', 'mcp__cindy_browser__call_tool']) {
      expect(describePermissionAction(toolName, { name: 'browser', args: { action: 'open', url: 'https://example.com' } }))
        .toEqual({ kind: 'browser', preview: 'open {"url":"https://example.com"}' });
    }
    expect(describePermissionAction('mcp__playwright__browser_click', { ref: 'e1' })).toEqual({ kind: 'browser', preview: JSON.stringify({ ref: 'e1' }, null, 2) });
  });

  it('lists every target when a command or file request names more than one', () => {
    expect(describePermissionAction('exec', { command: 'npm test', cmd: 'npm run build' }).preview).toBe('npm test\nnpm run build');
    expect(describePermissionAction('exec', { command: 'npm test', cwd: '/a', workdir: '/b' }).preview).toBe('npm test\n# cwd: /a\n# cwd: /b');
    expect(describePermissionAction('write', { file_path: '/a.ts', path: '/b.ts' })).toEqual({ kind: 'file-write', preview: '/a.ts\n/b.ts' });
    expect(describePermissionAction('write', { file_path: '/a.ts', path: '/a.ts' }).preview).toBe('/a.ts');
    expect(describePermissionAction('file_change', { path: '/a.ts', changes: [{ path: '/b.ts', kind: 'delete' }] })).toEqual({
      kind: 'file-write', preview: '/a.ts\ndelete /b.ts', files: [{ path: '/a.ts' }, { path: '/b.ts', change: 'delete' }],
    });
    expect(describePermissionAction('write', { path: '/a.ts', content: 'x', changes: [{ path: '/b.ts' }] })).toEqual({ kind: 'file-write', preview: '/a.ts' });
  });

  it.each([
    ['apply_patch', { path: '/a.ts', patch: '*** Delete File: /b.ts' }, '/a.ts\n*** Delete File: /b.ts'],
    ['apply_patch', { file_path: '/a.ts', input: '*** Delete File: /b.ts' }, '/a.ts\n*** Delete File: /b.ts'],
    ['patch', { path: '/a.ts', patch: '+one', input: '+two' }, '/a.ts\n+one\n+two'],
    ['apply_patch', { path: '/a.ts', patch: ['+one'] }, '/a.ts\n[\n  "+one"\n]'],
    ['apply_patch', { path: '/a.ts', patch: '+one', cwd: '/repo' }, '/a.ts\n{"cwd":"/repo"}\n+one'],
  ])('shows the whole patch of %s %j as a file change', (toolName, input, preview) => {
    expect(describePermissionAction(toolName, input)).toEqual({ kind: 'file-write', preview });
    const request = { kind: 'permission', requestId: 'req-1', toolName, input };
    expect(buildPermissionReviewPresentation(request)).toMatchObject({ title: '允许修改文件？', code: preview });
  });
});

describe('会话授权范围', () => {
  it('附加文件夹写明修改仍按当前权限', () => {
    expect(buildPermissionReviewPresentation({
      kind: 'permission', requestId: 'req-1', toolName: 'Bash', input: { command: 'ls /shared' },
      suggestions: [{ type: 'addDirectories', directories: ['/shared'], destination: 'session' }],
    }).sessionAllowScope).toEqual(['访问「/shared」中的文件（修改按当前权限）']);
  });
});
