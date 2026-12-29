import assert from 'node:assert/strict';

export default {
  name: 'ask-user-question',
  entry: './ask-user-question-fixture.tsx',
  viewport: { width: 800, height: 600 },
  real: 'AskUserQuestionPrompt, voice choice draft/confirmation, CompanionVoiceToolbar, question references, prompt shell and themes',
  notCovered: 'Actual microphone/ASR/TTS, task execution, host file contents, browser navigation and remote connectivity',
  stubs: {
    'src/renderer/voice-input/workletUrl': 'export function getVoiceInputWorkletUrl() { return "/fixture-worklet.js"; }',
    'src/renderer/voice-input/captureSession': `export async function startVoiceInputCaptureSession(options) {
      options.setEngine({ drainBufferedAudio: async () => {}, stop: async () => {} });
      if (!window.__uiPage.ctx.case.endsWith('starting')) options.onCaptureReady?.();
      return { ok: true, drainPendingChunks: () => {} };
    }`,
  },
  cases: {
    'copy-single': { about: 'Select option text without answering', data: { question: '确认发送吗？', preview: true } },
    'copy-multi': { about: 'Select option text without toggling', data: { question: '选择操作', preview: true, multi: true } },
    'input-free': { about: 'Free answer starts as one line beside voice and send, then wraps to full width', viewport: { width: 320, height: 620 }, data: { question: '请补充你看到的现象。', free: true } },
    'input-custom': { about: 'Custom choice starts as one line, then wraps to full width with inset controls', viewport: { width: 320, height: 620 }, data: { question: '你希望怎样处理？' } },
    'input-multi': { about: 'Multi-select custom answer uses one inset submit', viewport: { width: 320, height: 700 }, data: { question: '你希望保留哪些选项？', multi: true } },
    'input-plan': { about: 'Plan feedback starts as one line, then wraps to a full-width input', viewport: { width: 320, height: 550 }, data: {} },
    unanswered: { about: 'Expired unanswered question remains readable once in history at 320 px', viewport: { width: 320, height: 400 }, data: { question: '是否将测试包完整安装到 Duo？' } },
    withdrawn: { about: 'Withdrawn question retains draft and offers supplemental sending at 320 px', viewport: { width: 320, height: 700 }, data: { question: '你是否已经手动重新登录？', withdrawn: true } },
    'mcp-form-error': { about: 'MCP required/length error keeps draft at 320 px', viewport: { width: 320, height: 600 }, data: { question: 'Name', form: true } },
    'mcp-form-enum': { about: 'MCP literal Other enum survives and both values reach receipt', data: { question: 'Name', form: true } },
    default: { about: 'Question with a bare HTML filename and URL', data: { question: '请查看 sidebar-layout-v1.html 后确认这版交互形态是否可以进入正式实现。也可以查看 https://example.com/prototype。' } },
    narrow: { about: 'Long references at 320 px', viewport: { width: 320, height: 600 }, data: { question: '请查看 sidebar-layout-v1.html 或 https://example.com/prototypes/a-very-long-prototype-name-before-approval 后确认。' } },
    'dictation-starting': { about: 'Answer microphone starting', data: { question: '请补充你的意见。' } },
    'dictation-listening': { about: 'Answer recording with stop action', data: { question: '请补充你的意见。' } },
    'dictation-processing': { about: 'Answer transcription pending at 320 px', viewport: { width: 320, height: 600 }, data: { question: '请补充你的意见。' } },
    'dictation-speaker-filtered': { about: 'Answer recording explains that the voiceprint filter ignored someone else, at 320 px', viewport: { width: 320, height: 600 }, data: { question: '请补充你的意见。' } },
    unresolved: { about: 'Missing and ambiguous references remain plain text', data: { question: '请查看 missing.html 和 ambiguous.html，文件尚未找到或有重名时保持普通文字。' } },
    'voice-single': { about: 'Voice choice instructions with an active listening toolbar', data: { question: '你希望采用哪种方案？', voice: true } },
    'voice-multi': { about: 'Spoken multi-selection awaits confirmation in the existing card', viewport: { width: 800, height: 700 }, data: { question: '你希望保留哪些方案？', voice: true, multi: true } },
    'voice-narrow': { about: 'Voice confirmation and toolbar at 320 px', viewport: { width: 320, height: 800 }, data: { question: '你希望保留哪些方案？', voice: true, multi: true } },
    'voice-speaker-filtered': { about: 'Call bar explains that the voiceprint filter ignored someone else', data: { question: '你希望采用哪种方案？', voice: true, speakerFiltered: true } },
    'option-preview': { about: 'Option preview renders readable markdown outside the option button', viewport: { width: 760, height: 760 }, data: { question: '发出预览这条现状说明，要发吗？', preview: true } },
    'option-preview-narrow': { about: 'Option preview remains readable and scrollable at 320 px', viewport: { width: 320, height: 640 }, data: { question: '发出预览这条现状说明，要发吗？', preview: true } },
    'async-image-compose': { about: 'Async question supports single-select option, note, image thumbnails, and removal', viewport: { width: 800, height: 700 }, data: { question: '你希望按哪一版调整？', asyncImages: true } },
    'async-remote-compose': { about: 'Remote async question submits a single-select option and note together without image controls', data: { question: '你希望按哪一版调整？', asyncRemote: true } },
    'blocking-multi-compose': { about: 'Blocking multi-step single-select keeps typed supplement when clicking an option and preserves 1-click fast advance on unexpanded steps', viewport: { width: 800, height: 620 }, data: { question: '' } },
    'blocking-back-supplement': { about: 'Returning to a fast-selected blocking single-select step and opening custom input keeps the selected option checked for supplementing', viewport: { width: 800, height: 620 }, data: { question: '' } },
    'answered-images': { about: 'Answered bubbles show pure-image answers without Skipped and combined option + note + image', viewport: { width: 800, height: 640 }, data: { question: '' } },
    'multi-step-unlabeled': { about: 'Multi-question unlabeled step pills share the header row as uniform 28px circles flush with options and input', viewport: { width: 840, height: 560 }, data: { question: '' } },
    'async-queue-multi': { about: 'Multi-card async queue overview and labeled step pills stay pinned above scroll without duplicate headers', viewport: { width: 820, height: 640 }, data: { question: '' } },
    'async-queue-narrow': { about: 'A long pinned async queue scrolls without pushing the header or question offscreen', viewport: { width: 320, height: 600 }, data: { question: '' } },
    'history-followup': { about: 'History cards inline follow-up toggle without an orphan header row and expand clickable options cleanly', viewport: { width: 760, height: 680 }, data: { question: '' } },
  },
  async ready(page) {
    await page.locator('main').waitFor();
  },
  async check(page, ui) {
    if (ui.case.startsWith('copy-')) {
      const minimizeLabel = await ui.t('chat.askUserQuestion.minimizeAriaLabel');
      const minimize = page.getByRole('button', { name: minimizeLabel });
      await minimize.hover();
      await page.getByRole('tooltip', { name: minimizeLabel }).waitFor();
      await minimize.click();
      await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.restoreAriaLabel') }).click();
      const title = page.getByText('发送', { exact: true });
      const description = page.getByText('按预览原文发到群里。', { exact: true });
      const from = await title.boundingBox();
      const to = await description.boundingBox();
      await page.mouse.move(from.x + 1, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width - 2, to.y + to.height / 2, { steps: 12 });
      await page.mouse.up();
      const selection = await page.evaluate(() => window.getSelection().toString());
      assert.match(selection, /发送[\s\S]*按预览原文发到群里。/);
      assert.equal(await page.getByTestId('mcp-form-receipt').count(), 0);
      if (ui.case === 'copy-multi') {
        const checkbox = page.getByRole('checkbox', { name: /发送/ });
        assert.equal(await checkbox.isChecked(), false);
        const box = await checkbox.boundingBox();
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 1, y);
        await page.mouse.up();
        assert.equal(await checkbox.isChecked(), true);
        await checkbox.click();
        assert.equal(await checkbox.isChecked(), false);
        await description.click();
        assert.equal(await checkbox.isChecked(), true);
        await checkbox.press('Space');
        assert.equal(await checkbox.isChecked(), false);
      } else {
        await title.click();
        await page.getByTestId('mcp-form-receipt').waitFor();
      }
      return;
    }
    const checkSingleLine = async () => {
      const frame = page.getByTestId('interaction-answer-composer');
      const fieldBox = await frame.locator('textarea').boundingBox();
      const sendBox = await frame.getByRole('button').last().boundingBox();
      assert.ok((await frame.boundingBox()).height <= 56, 'An empty answer takes a single line');
      assert.ok(sendBox.x >= fieldBox.x + fieldBox.width, 'Actions sit beside a single-line answer');
      assert.ok(Math.abs(sendBox.y + sendBox.height / 2 - (fieldBox.y + fieldBox.height / 2)) <= 2, 'The line is centred on the actions');
    };
    const checkComposer = async () => {
      const frame = page.getByTestId('interaction-answer-composer');
      const field = frame.locator('textarea');
      const frameBox = await frame.boundingBox();
      const fieldBox = await field.boundingBox();
      assert.ok(fieldBox.width >= frameBox.width - 30, 'Text occupies the full input width');
      const send = frame.getByRole('button').last();
      const sendBox = await send.boundingBox();
      assert.ok(sendBox.y >= fieldBox.y + fieldBox.height - 1, 'Actions sit below the text');
      assert.ok(sendBox.x >= frameBox.x && sendBox.x + sendBox.width <= frameBox.x + frameBox.width, 'Send stays inside the frame');
      assert.equal((await send.textContent()).trim(), '', 'Send uses an icon, not a long label');
      assert.ok(await send.getAttribute('aria-label'), 'Icon keeps its accessible action name');
    };
    if (ui.case.startsWith('input-')) {
      if (ui.case === 'input-plan') await page.getByRole('button', { name: await ui.t('newChat.planReview.feedbackPlaceholder'), exact: true }).click();
      else if (ui.case !== 'input-free') {
        if (ui.case === 'input-multi') await page.getByText('可以，按这版实现', { exact: true }).click();
        await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.customAnswer') }).click();
      }
      await checkSingleLine();
      await page.locator('textarea').fill('已重新登录，另补充一个现象。\n这里应该有充足的文字输入空间。');
      await checkComposer();
      const field = page.locator('textarea');
      await field.fill(Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行反馈`).join('\n'));
      await checkComposer();
      const canScroll = await field.evaluate((el) =>
        el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto');
      assert.ok(canScroll, 'Long answers remain scrollable after expanding from short text');
      await field.evaluate((el) => { el.scrollTop = 0; });
      await field.hover();
      await page.mouse.wheel(0, 120);
      await page.waitForFunction(() => document.querySelector('textarea').scrollTop > 0);
      await field.fill('缩短后的反馈。\n第二行。');
      assert.ok(await field.evaluate((el) => el.scrollHeight <= el.clientHeight), 'Shortened answers fit without scrolling');
      return;
    }
    if (ui.case === 'unanswered') {
      await page.getByText(await ui.t('chat.askUserQuestion.unanswered'), { exact: true }).waitFor();
      assert.equal(await page.getByText('是否将测试包完整安装到 Duo？', { exact: true }).count(), 1);
      assert.equal(await page.getByText('✓', { exact: true }).count(), 0);
      return;
    }
    if (ui.case === 'withdrawn') {
      await page.getByRole('status').waitFor();
      assert.equal(await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.skip'), exact: true }).count(), 0);
      const input = page.getByPlaceholder(await ui.t('chat.askUserQuestion.answerPlaceholder'));
      await checkSingleLine();
      await input.fill('已重新登录，另补充一个现象。');
      assert.equal(await input.inputValue(), '已重新登录，另补充一个现象。');
      await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.sendSupplement'), exact: true }).waitFor();
      await input.fill('已重新登录，另补充一个现象。\n这里应该有充足的文字输入空间。');
      await checkComposer();
      return;
    }
    if (ui.case.startsWith('mcp-form-')) {
      await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.skip'), exact: true }).click();
      await page.getByRole('alert').waitFor();
      const input = page.getByPlaceholder(await ui.t('chat.askUserQuestion.answerPlaceholder'));
      await input.fill('ab');
      await input.press('Enter');
      assert.equal(await input.inputValue(), 'ab');
      assert.equal(await page.getByTestId('mcp-form-receipt').count(), 0);
      if (ui.case === 'mcp-form-error') return;
      await input.fill('Orbit');
      await input.press('Enter');
      await page.getByText('Other', { exact: true }).waitFor();
      assert.equal(await page.getByText(await ui.t('chat.askUserQuestion.customAnswer'), { exact: true }).count(), 0);
      await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.skip'), exact: true }).click();
      await page.getByRole('alert').waitFor();
      await page.getByText('Other', { exact: true }).click();
      await page.getByTestId('mcp-form-receipt').waitFor();
      assert.deepEqual(JSON.parse(await page.getByTestId('mcp-form-receipt').textContent()), { name: 'Orbit', kind: 'Other' });
      return;
    }
    if (ui.case.startsWith('dictation-')) {
      const mic = page.getByTestId('ask-user-voice');
      await mic.click();
      await page.waitForFunction(() => document.querySelector('[data-testid="ask-user-voice"]')?.getAttribute('aria-pressed') === 'true');
      if (ui.case !== 'dictation-starting') {
        await page.waitForFunction(() => document.querySelector('[data-testid="ask-user-voice"]')?.getAttribute('aria-busy') === 'false');
        await page.evaluate(() => window.__uiPage.emit('voice', {
          type: 'draft', runId: 'fixture-voice', text: '建议保留原来的内容，并把语音录入的状态提示做得更清楚。', source: 'partial',
        }));
      }
      if (ui.case === 'dictation-processing') await mic.click();
      if (ui.case === 'dictation-speaker-filtered') {
        await page.evaluate(() => window.__uiPage.emit('voice', { type: 'speaker-filtered', runId: 'fixture-voice' }));
        await page.getByText(await ui.t('voiceInputOverlay.speakerFiltered')).waitFor();
      }
      const recording = ui.case === 'dictation-listening' || ui.case === 'dictation-speaker-filtered';
      assert.equal(await mic.getAttribute('aria-busy'), recording ? 'false' : 'true');
      assert.equal(await mic.isDisabled(), ui.case === 'dictation-processing');
      return;
    }
    const readVoiceFrame = () => page.getByTestId('ask-user-voice').evaluate((node) => ({
      radius: parseFloat(getComputedStyle(node).borderTopLeftRadius),
      width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height,
    }));
    if (ui.case === 'blocking-multi-compose') {
      const q1Label = '同时发送：先发评论再私聊通知';
      const q1RawLabel = `${q1Label} (Recommended)`;
      const q2Label = '顺手现在就修';
      const q2RawLabel = `${q2Label} (Recommended)`;
      const note = '私聊里顺带附一下评论链接';
      const addImage = page.getByTestId('ask-user-add-image');
      const receipt = page.getByTestId('mcp-form-receipt');
      assert.equal(await addImage.count(), 0);
      await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.customAnswer') }).click();
      assert.equal(await addImage.count(), 0);
      const input = page.getByPlaceholder(await ui.t('chat.askUserQuestion.answerPlaceholder'));
      await input.fill(note);
      const q1Option = page.getByRole('button', { name: new RegExp(q1Label) });
      await q1Option.click();
      await page.waitForTimeout(350);
      await ui.capture('after-option-click');
      assert.equal(await receipt.count(), 0);
      assert.equal(await q1Option.getAttribute('aria-pressed'), 'true');
      assert.equal(await input.inputValue(), note);
      await page.getByTestId('ask-user-custom-next').click();
      await page.getByText('过期状态判断这块，要不要顺手一起修？', { exact: true }).waitFor();
      await page.getByRole('button', { name: new RegExp(q2Label) }).click();
      await receipt.waitFor({ state: 'attached' });
      assert.deepEqual(JSON.parse(await receipt.textContent()), {
        send: JSON.stringify([q1RawLabel, note]),
        quota: q2RawLabel,
      });
      return;
    }
    if (ui.case === 'blocking-back-supplement') {
      const q1Label = '同时发送：先发评论再私聊通知';
      const q1RawLabel = `${q1Label} (Recommended)`;
      const q2Label = '顺手现在就修';
      const q2RawLabel = `${q2Label} (Recommended)`;
      const note = '发完把链接发我确认';
      const receipt = page.getByTestId('mcp-form-receipt');
      await page.getByRole('button', { name: new RegExp(q1Label) }).click();
      await page.getByText('过期状态判断这块，要不要顺手一起修？', { exact: true }).waitFor();
      await page.getByRole('button', { name: new RegExp(await ui.t('chat.askUserQuestion.back')) }).click();
      await page.getByText('是否按调整后的草稿发送评论和消息？', { exact: true }).waitFor();
      await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.customAnswer') }).click();
      await ui.capture('back-open-supplement');
      const q1Option = page.getByRole('button', { name: new RegExp(q1Label) });
      assert.equal(await q1Option.getAttribute('aria-pressed'), 'true');
      const input = page.getByPlaceholder(await ui.t('chat.askUserQuestion.answerPlaceholder'));
      await input.fill(note);
      await page.getByTestId('ask-user-custom-next').click();
      await page.getByText('过期状态判断这块，要不要顺手一起修？', { exact: true }).waitFor();
      await page.getByRole('button', { name: new RegExp(q2Label) }).click();
      await receipt.waitFor({ state: 'attached' });
      assert.deepEqual(JSON.parse(await receipt.textContent()), {
        send: JSON.stringify([q1RawLabel, note]),
        quota: q2RawLabel,
      });
      return;
    }
    if (ui.case === 'async-remote-compose') {
      const label = '可以，按这版实现';
      const note = '按钮保留在右下角';
      const addImage = page.getByTestId('ask-user-add-image');
      const receipt = page.getByTestId('mcp-form-receipt');
      const option = page.getByRole('button', { name: new RegExp(label) });
      assert.equal(await addImage.count(), 0);
      await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.customAnswer') }).click();
      assert.equal(await addImage.count(), 0);
      const input = page.getByPlaceholder(await ui.t('chat.askUserQuestion.answerPlaceholder'));
      await input.fill(note);
      await option.click();
      assert.equal(await receipt.count(), 0);
      assert.equal(await option.getAttribute('aria-pressed'), 'true');
      await option.click();
      assert.equal(await receipt.count(), 0);
      assert.equal(await option.getAttribute('aria-pressed'), 'false');
      assert.equal(await input.inputValue(), note);
      await option.click();
      assert.equal(await option.getAttribute('aria-pressed'), 'true');
      assert.equal(await receipt.count(), 0);
      await ui.capture('selected');
      await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.submit'), exact: true }).click();
      await receipt.waitFor();
      assert.deepEqual(JSON.parse(await receipt.textContent()), {
        answers: { '你希望按哪一版调整？': JSON.stringify([label, note]) },
      });
      return;
    }
    if (ui.case === 'async-image-compose') {
      const strip = page.getByTestId('ask-user-image-strip');
      const firstThumbnail = strip.getByAltText('layout-a.png', { exact: true });
      const remainingThumbnail = strip.getByAltText('layout-b.png', { exact: true });
      const remainingHoverPreview = page.locator('img[alt="layout-b.png"]:not([data-testid="ask-user-image-strip"] img)');
      await strip.waitFor();
      assert.equal(await firstThumbnail.count(), 1);
      assert.equal(await remainingThumbnail.count(), 1);
      assert.equal(await remainingHoverPreview.count(), 0);
      await strip.getByRole('button', { name: 'Remove layout-a.png', exact: true }).click();
      assert.equal(await page.getByAltText('layout-a.png', { exact: true }).count(), 0);
      await remainingThumbnail.hover();
      await remainingHoverPreview.waitFor({ state: 'visible' });
      assert.equal(await remainingHoverPreview.count(), 1);
      assert.equal(await remainingThumbnail.count(), 1);
      await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.submit'), exact: true }).click();
      await page.getByTestId('mcp-form-receipt').waitFor();
      const parsed = JSON.parse(await page.getByTestId('mcp-form-receipt').textContent());
      assert.deepEqual(parsed.images, ['layout-b.png']);
      return;
    }
    if (ui.case === 'multi-step-unlabeled') {
      const step0 = await page.getByTestId('ask-user-step-0').boundingBox();
      const step2 = await page.getByTestId('ask-user-step-2').boundingBox();
      const step3 = await page.getByTestId('ask-user-step-3').boundingBox();
      const minimize = await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.minimizeAriaLabel') }).boundingBox();
      const scrollBox = await page.getByTestId('interaction-prompt-scroll-region').boundingBox();
      const pinnedBox = await page.getByTestId('interaction-prompt-pinned').boundingBox();
      const questionBox = await page.getByText('关于「PR 维护及合并」', { exact: false }).boundingBox();
      assert.ok(Math.abs(step0.width - step0.height) <= 0.5, `answered step circle ${step0.width}x${step0.height}`);
      assert.ok(Math.abs(step2.width - step2.height) <= 0.5, `active step circle ${step2.width}x${step2.height}`);
      assert.ok(Math.abs(step0.width - step2.width) <= 0.5 && Math.abs(step0.height - step3.height) <= 0.5, 'step pills share identical geometry');
      assert.ok(Math.abs(step0.y - minimize.y) <= 2, `steps share top row with minimize (${step0.y} vs ${minimize.y})`);
      assert.ok(step0.y + step0.height <= scrollBox.y + 1, 'steps stay pinned outside the scroll region');
      assert.ok(questionBox.y - (step0.y + step0.height) >= 10, `clear vertical gap above question (${questionBox.y - (step0.y + step0.height)}px)`);
      const optRight = await page.getByRole('button', { name: /严格对齐 XDial/ }).evaluate((n) => n.getBoundingClientRect().right);
      assert.ok(Math.abs(pinnedBox.x + pinnedBox.width - (minimize.x + minimize.width)) <= 1, 'pinned row right edge aligns with minimize');
      assert.ok(Math.abs(optRight - (minimize.x + minimize.width)) <= 1.5, `option right edge aligns with minimize (${optRight} vs ${minimize.x + minimize.width})`);
      return;
    }
    if (ui.case === 'async-queue-multi') {
      const overview = await page.getByTestId('ask-user-pending-overview').boundingBox();
      const steps = await page.getByTestId('ask-user-question-steps').boundingBox();
      const scrollBox = await page.getByTestId('interaction-prompt-scroll-region').boundingBox();
      const closeAll = await page.getByTestId('ask-user-close-all').evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return { height: rect.height, radius: parseFloat(getComputedStyle(node).borderTopLeftRadius) };
      });
      assert.ok(overview.y + overview.height <= steps.y + 1, 'queue overview sits cleanly above step tabs');
      assert.ok(steps.y + steps.height <= scrollBox.y + 1, 'queue overview and steps stay pinned above scroll region');
      assert.ok(closeAll.radius >= closeAll.height / 2 - 1, `Close all uses pill radius (${closeAll.radius} vs ${closeAll.height / 2})`);
      return;
    }
    if (ui.case === 'async-queue-narrow') {
      const overview = page.getByTestId('ask-user-pending-overview');
      const queue = overview.getByRole('tablist');
      const minimize = page.getByRole('button', { name: await ui.t('chat.askUserQuestion.minimizeAriaLabel') });
      const next = minimize.locator('..').getByRole('button', { name: await ui.t('chat.askUserQuestion.next'), exact: true });
      const question = page.getByText('若灰度期间错误率上升，是否自动回滚到上一个稳定版本？', { exact: true });
      for (const control of [minimize, next, question, overview.getByTestId('ask-user-close-all')]) {
        assert.ok((await control.boundingBox()).y >= 0, 'pinned queue must leave the top controls and question onscreen');
      }
      assert.ok(await queue.evaluate((node) => node.scrollWidth > node.clientWidth), 'remaining chips overflow the single queue row horizontally');
      await queue.evaluate((node) => { node.scrollLeft = node.scrollWidth; });
      await next.click();
      const selected = queue.getByTestId('ask-user-queue-item-1');
      assert.equal(await selected.getAttribute('aria-selected'), 'true');
      assert.ok(await selected.evaluate((node) => {
        const chip = node.getBoundingClientRect();
        const row = node.parentElement.getBoundingClientRect();
        return chip.left >= row.left - 1 && chip.right <= row.right + 1;
      }), 'next-card navigation reveals the selected chip inside the queue');
      const last = queue.getByRole('tab').last();
      await last.focus();
      await last.press('Enter');
      assert.equal(await last.getAttribute('aria-selected'), 'true');
      return;
    }
    if (ui.case === 'history-followup') {
      const firstCard = page.getByTestId('ask-user-history-bubble').first();
      const firstQuestion = await firstCard.getByText('是否保留当前草稿', { exact: false }).boundingBox();
      const firstToggle = await firstCard.getByTestId('ask-user-followup-toggle').boundingBox();
      assert.ok(Math.abs(firstToggle.y - firstQuestion.y) <= 6, `inline toggle shares first row (${firstToggle.y} vs ${firstQuestion.y})`);
      await firstCard.getByTestId('ask-user-followup-toggle').click();
      await firstCard.getByTestId('ask-user-followup-editor-0').waitFor();
      await firstCard.getByRole('button', { name: /继续执行/ }).click();
      assert.equal(await firstCard.getByRole('button', { name: /继续执行/ }).getAttribute('aria-pressed'), 'true');
      return;
    }
    if (ui.case === 'answered-images') {
      assert.equal(await page.getByTestId('ask-user-answer-images').count(), 2);
      assert.equal(await page.getByText(await ui.t('chat.askUserQuestion.skippedAnswer'), { exact: true }).count(), 0);
      assert.equal(await page.getByText('可以，按这版实现', { exact: true }).count(), 1);
      assert.equal(await page.getByText('按钮位置参考附图 MARK-B', { exact: true }).count(), 1);
      return;
    }
    if (ui.case.startsWith('option-preview')) {
      const badgeLabel = await ui.t('chat.askUserQuestion.recommended');
      const recommended = page.getByRole('button', { name: /发送/ }).filter({
        has: page.getByText(badgeLabel, { exact: true }),
      });
      assert.equal(await recommended.getByText('发送', { exact: true }).count(), 1);
      const rowAppearance = (node) => ({
        background: getComputedStyle(node).backgroundColor,
        leftBorder: getComputedStyle(node, '::before').borderLeftWidth,
      });
      const ordinary = page.getByRole('button', { name: /先不发/ });
      assert.deepEqual(await recommended.evaluate(rowAppearance), await ordinary.evaluate(rowAppearance));
      const badge = recommended.getByText(badgeLabel, { exact: true });
      assert.ok(await badge.isVisible());
      const badgeBox = await badge.boundingBox();
      const descriptionBox = await recommended.getByText('按预览原文发到群里。', { exact: true }).boundingBox();
      assert.ok(badgeBox && descriptionBox && descriptionBox.x + descriptionBox.width >= badgeBox.x + badgeBox.width);
      const previewBox = page.getByTestId('ask-user-option-preview-1');
      await previewBox.waitFor();
      assert.ok((await previewBox.textContent()).includes('镜像与自动更新'), 'Option preview markdown renders visibly');
      await previewBox.click();
      assert.equal(await page.getByTestId('mcp-form-receipt').count(), 0, 'Clicking inside option preview must not submit the option');
      assert.equal(await page.getByTestId('ask-user-option-preview-2').count(), 0, 'Options without preview do not render a preview frame');
      return;
    }
    if (ui.case.startsWith('voice-')) {
      assert.equal(await page.locator('.companion-voice-toolbar').count(), 1);
      assert.equal(await page.getByText(await ui.t('voiceInputOverlay.speakerFiltered')).count(),
        ui.case === 'voice-speaker-filtered' ? 1 : 0);
      assert.ok(await page.getByRole('status').count() >= 2);
      assert.equal(await page.getByTestId('ask-user-voice').count(), 0);
      return;
    }
    const voiceFrame = await readVoiceFrame();
    assert.equal(voiceFrame.width, voiceFrame.height);
    assert.ok(voiceFrame.radius >= voiceFrame.height / 2);
    const optionBadgeRight = await page.getByRole('button', { name: /可以，按这版实现/ })
      .evaluate((node) => node.lastElementChild.getBoundingClientRect().right);
    const customBadge = await page.getByTestId('ask-user-custom-badge').evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    });
    const voiceRight = await page.getByTestId('ask-user-voice').evaluate((node) => node.getBoundingClientRect().right);
    assert.ok(Math.abs(customBadge.right - optionBadgeRight) < 0.5, `badge column ${customBadge.right} vs ${optionBadgeRight}`);
    assert.ok(voiceRight <= customBadge.left, 'Microphone sits before the free-text badge');
    if (ui.case !== 'unresolved') await page.getByRole('link', { name: 'sidebar-layout-v1.html' }).waitFor();
    assert.equal(await page.getByRole('link').count(), ui.case === 'unresolved' ? 0 : 2);
    if (ui.case !== 'unresolved') {
      assert.equal(await page.getByRole('link', { name: 'sidebar-layout-v1.html' }).evaluate((node) => getComputedStyle(node).textDecorationLine), 'underline');
    }
    await page.getByRole('button', { name: await ui.t('chat.askUserQuestion.customAnswer') }).click();
    const expandedFrame = await readVoiceFrame();
    assert.equal(expandedFrame.width, 30);
    assert.equal(expandedFrame.height, 30);
    assert.ok(expandedFrame.radius >= 15, 'Expanded microphone action frame follows the unified 30px pill spec');
  },
};
