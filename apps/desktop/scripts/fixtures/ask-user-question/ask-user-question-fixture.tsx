import { useEffect, useRef, useState } from 'react';
import { mountPage, forbid, subscription } from '../../ui-page/harness';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';
import { PlanActionCard } from '../../../src/renderer/components/new-chat/PlanActionCard';
import { AskUserQuestionPrompt } from '../../../src/renderer/components/new-chat/AskUserQuestionPrompt';
import { AskUserQuestionBubble } from '../../../src/renderer/components/chat/AskUserQuestionBubble';
import type { ChatMessage, AskUserDraft, AskUserViewerState } from '../../../src/renderer/lib/makerChatStore';
import type { VoiceQuestionTarget } from '../../../src/renderer/components/new-chat/voiceQuestionSelection';
import { CompanionVoiceToolbar } from '../../../src/renderer/features/bots/voice/CompanionVoiceToolbar';

import type { AttachedFile } from '../../../src/renderer/lib/fileTypes';

const FIXTURE_IMAGE_A =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" rx="16" fill="#1e293b"/><rect x="24" y="24" width="120" height="56" rx="10" fill="#38bdf8"/><text x="40" y="58" font-family="sans-serif" font-size="22" font-weight="700" fill="#0f172a">MARK-A</text><text x="24" y="132" font-family="sans-serif" font-size="16" fill="#e2e8f0">Layout screenshot A</text></svg>');
const FIXTURE_IMAGE_B =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" rx="16" fill="#14532d"/><circle cx="72" cy="72" r="32" fill="#4ade80"/><text x="122" y="80" font-family="sans-serif" font-size="22" font-weight="700" fill="#dcfce7">MARK-B</text><text x="24" y="146" font-family="sans-serif" font-size="16" fill="#bbf7d0">Layout screenshot B</text></svg>');

function Fixture({ question, voice, multi, form = false, speakerFiltered = false, withdrawn = false, free = false, preview = false, asyncImages = false }: {
  question: string;
  voice?: boolean;
  multi?: boolean;
  form?: boolean;
  speakerFiltered?: boolean;
  withdrawn?: boolean;
  free?: boolean;
  preview?: boolean;
  asyncImages?: boolean;
}) {
  const [receipt, setReceipt] = useState<{ answers: Record<string, string>; images?: string[] } | null>(null);
  const [draft, setDraft] = useState<AskUserDraft | null>(() =>
    asyncImages
      ? {
          requestId: 'review',
          currentIndex: 0,
          answers: {},
          started: true,
          showCustomInput: true,
          selectedLabels: ['可以，按这版实现'],
          customInput: '按钮位置参考第一张截图红框',
          attachments: [
            {
              id: 'fixture-img-a',
              name: 'layout-a.png',
              path: 'clipboard://layout-a',
              ext: '.png',
              size: 1240,
              category: 'image',
              mimeType: 'image/svg+xml',
              url: FIXTURE_IMAGE_A,
              originalName: 'layout-a.png',
            },
            {
              id: 'fixture-img-b',
              name: 'layout-b.png',
              path: 'clipboard://layout-b',
              ext: '.png',
              size: 1180,
              category: 'image',
              mimeType: 'image/svg+xml',
              url: FIXTURE_IMAGE_B,
              originalName: 'layout-b.png',
            },
          ],
        }
      : null,
  );
  const [viewerState, setViewerState] = useState<AskUserViewerState>('expanded');
  const bridge = useRef<VoiceQuestionTarget | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (voice && multi) bridge.current?.receive('第一项和第二项');
  }, [voice, multi]);
  return <main className="mx-auto w-full max-w-[720px] min-w-0 p-4">
    {voice ? <div className="mb-4"><CompanionVoiceToolbar
      bot={{ id: 'fixture', name: 'Cindy' }}
      state={{ phase: 'listening', transcript: '', unsent: '', level: 0, error: null,
        muted: false, microphonePending: false, microphoneError: false, speakerFiltered, exitCountdown: null }}
      questionPending loading={false} blocked={false} configurationError={false} titleRef={titleRef}
      onResume={forbid('resume')} onMute={forbid('mute')} onInterrupt={forbid('interrupt')}
      onSend={forbid('send')} onCancelExit={forbid('cancel exit')} onClose={forbid('close')}
      onConfigure={forbid('configure')} /></div> : null}
    <AskUserQuestionPrompt sessionId="question-evidence" workingDir="/project"
      allowImageAttachments={asyncImages}
      voiceBridge={voice ? bridge : undefined}
      pending={{ requestId: 'review', ...(withdrawn ? { delivery: 'async' as const, withdrawalReason: '已从日志确认登录恢复，无需再次确认。' } : asyncImages ? { delivery: 'async' as const } : {}), questions: form ? [
        { id: 'name', header: '确认原型', question: 'Name', answerConstraints: { required: true, minLength: 3, maxLength: 5 } },
        { id: 'kind', header: '确认原型', question: 'Kind', options: [{ label: 'Personal' }, { label: 'Other' }],
          answerConstraints: { required: true, choices: ['Personal', 'Other'] } },
      ] : [{ header: preview ? '群里同步' : '确认原型', question, multiSelect: multi, options: free ? undefined : preview ? [
        {
          label: '发送 (Recommended)',
          description: '按预览原文发到群里。',
          preview: [
            '现在的情况同步一下：云桌面已经可以用了，只是还有几处缺陷，用起来不太方便。下面这些补齐之后，日常更新基本就不用再找人了：',
            '',
            '1. **镜像与自动更新**：新镜像已就绪，首次开机自动安装最新版，更新不再弹窗要密码。',
            '2. **空闲自动更新**：客户端合并后随下个版本发布。',
            '3. **后台换镜像**：上线后直接在后台切换，不再改代码发版。',
            '4. **原地重装与改名**：等待生产预检完成后开启。',
            '5. **Host 上线**：随本次镜像清单一起生效。',
            '6. **自动升级**：交付服务按顺序自动升级。',
          ].join('\n'),
        },
        { label: '先不发，我改改', description: '先不发，你说要改哪里，我改好再给你看。' },
      ] : [
        { label: '可以，按这版实现' }, { label: '还需要调整' },
      ] }] }}
      onAnswer={form || preview || asyncImages ? (_id, answers, attachments?: AttachedFile[]) => setReceipt({ answers, ...(attachments?.length ? { images: attachments.map((item) => item.name) } : {}) }) : forbid('answer question')}
      draft={draft} onDraftChange={setDraft} viewerState={viewerState} onViewerStateChange={setViewerState} />
    {receipt && <output data-testid="mcp-form-receipt">{JSON.stringify(form ? receipt.answers : receipt)}</output>}
  </main>;
}

void mountPage({
  host: {
    voiceInput: {
      getDataSnapshot: () => ({ settings: { ...getDefaultVoiceInputSettings('darwin'), playInteractionSound: false, muteSystemAudio: false } }),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      getSystemPermissionsCached: () => ({ microphone: { ok: true }, accessibility: { ok: true } }),
      getReadinessCached: () => ({ ok: true }),
      getHistoryForRefinement: () => [],
      onEvent: subscription('voice'),
      start: async () => ({ ok: true, runId: 'fixture-voice' }),
      stop: async () => ({ ok: true }),
      cancel: async () => ({ ok: true }),
      drainAudioQueue: async () => ({ ok: true }),
    },
    resolvePathBatch: async ({ hrefs }: { hrefs: string[] }) => Object.fromEntries(hrefs.map((href) => [href,
      href === 'missing.html' ? { status: 'none', candidates: [] }
        : href === 'ambiguous.html' ? { status: 'multiple', candidates: ['/project/a/ambiguous.html', '/project/b/ambiguous.html'] }
        : { status: 'unique', candidates: [href.startsWith('/') ? href : '/project/' + href], kind: 'file' },
    ])),
  },
  render: (ctx) => ctx.case === 'input-plan' ? <main className="w-full p-4"><PlanActionCard requestId="plan" onRespond={forbid('respond plan')} /></main> : ctx.case === 'unanswered' ? <main className="p-4"><AskUserQuestionBubble message={{
    clientId: 'question-history', role: 'ask_user', content: '', timestamp: Date.now(),
    askUserStatus: 'expired', askUserQuestions: [{ question: String(ctx.data.question) }],
  } as ChatMessage} /></main> : ctx.case === 'answered-images' ? <main className="mx-auto flex w-full max-w-[720px] flex-col gap-3 p-4">
    <AskUserQuestionBubble sessionId="question-evidence" message={{
      clientId: 'question-pure-image', role: 'ask_user', content: '', isStreaming: false,
      askUserStatus: 'answered', askUserQuestions: [{ question: '请贴一张当前页面的截图。' }],
      askUserAnswers: { '请贴一张当前页面的截图。': '' },
      askUserImages: [{ url: FIXTURE_IMAGE_A, mimeType: 'image/svg+xml', originalName: 'layout-a.png' }],
    }} />
    <AskUserQuestionBubble sessionId="question-evidence" message={{
      clientId: 'question-combo-image', role: 'ask_user', content: '', isStreaming: false,
      askUserStatus: 'answered', askUserQuestions: [{ question: '你希望按哪一版调整？' }],
      askUserAnswers: { '你希望按哪一版调整？': JSON.stringify(['可以，按这版实现', '按钮位置参考附图 MARK-B']) },
      askUserImages: [{ url: FIXTURE_IMAGE_B, mimeType: 'image/svg+xml', originalName: 'layout-b.png' }],
    }} />
  </main> : <Fixture question={String(ctx.data.question)} voice={ctx.data.voice === true} multi={ctx.data.multi === true}
    speakerFiltered={ctx.data.speakerFiltered === true} withdrawn={ctx.data.withdrawn === true} form={ctx.data.form === true} free={ctx.data.free === true} preview={ctx.data.preview === true} asyncImages={ctx.data.asyncImages === true} />,
});
