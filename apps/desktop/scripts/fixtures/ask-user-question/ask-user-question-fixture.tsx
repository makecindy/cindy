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

function Fixture({ question, voice, multi, form = false, speakerFiltered = false, withdrawn = false, free = false, preview = false, asyncImages = false, asyncRemote = false }: {
  question: string;
  voice?: boolean;
  multi?: boolean;
  form?: boolean;
  speakerFiltered?: boolean;
  withdrawn?: boolean;
  free?: boolean;
  preview?: boolean;
  asyncImages?: boolean;
  asyncRemote?: boolean;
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
      pending={{ requestId: 'review', delivery: withdrawn || asyncImages || asyncRemote ? 'async' : undefined, ...(withdrawn ? { withdrawalReason: '已从日志确认登录恢复，无需再次确认。' } : {}), questions: form ? [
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
      onAnswer={form || preview || asyncImages || asyncRemote ? (_id, answers, attachments?: AttachedFile[]) => setReceipt({ answers, ...(attachments?.length ? { images: attachments.map((item) => item.name) } : {}) }) : forbid('answer question')}
      draft={draft} onDraftChange={setDraft} viewerState={viewerState} onViewerStateChange={setViewerState} />
    {receipt && <output data-testid="mcp-form-receipt">{JSON.stringify(form ? receipt.answers : receipt)}</output>}
  </main>;
}

function BlockingMultiComposeFixture() {
  const [viewerState, setViewerState] = useState<AskUserViewerState>('expanded');
  const [draft, setDraft] = useState<AskUserDraft | null>(null);
  const [receipt, setReceipt] = useState<Record<string, string> | null>(null);
  const questions = [
    {
      id: 'send',
      header: '发送确认',
      question: '是否按调整后的草稿发送评论和消息？',
      options: [
        { label: '同时发送：先发评论再私聊通知 (Recommended)' },
        { label: '只发评论，先不私聊' },
      ],
    },
    {
      id: 'quota',
      header: '顺手修复',
      question: '过期状态判断这块，要不要顺手一起修？',
      options: [
        { label: '顺手现在就修 (Recommended)' },
        { label: '先记成跟进项，以后再处理' },
      ],
    },
  ];
  return (
    <main className="mx-auto flex w-full max-w-[740px] min-w-0 flex-col gap-4 p-4">
      {!receipt ? (
        <AskUserQuestionPrompt
          sessionId="question-evidence"
          workingDir="/project"
          allowImageAttachments
          pending={{ requestId: 'blocking-multi-compose', questions }}
          onAnswer={(_id, answers) => setReceipt(answers)}
          draft={draft}
          onDraftChange={setDraft}
          viewerState={viewerState}
          onViewerStateChange={setViewerState}
        />
      ) : (
        <>
          <AskUserQuestionBubble
            sessionId="question-evidence"
            message={{
              clientId: 'blocking-multi-answered',
              role: 'ask_user',
              content: '',
              isStreaming: false,
              askUserStatus: 'answered',
              askUserQuestions: questions,
              askUserAnswers: receipt,
            }}
          />
          <output data-testid="mcp-form-receipt" className="sr-only">{JSON.stringify(receipt)}</output>
        </>
      )}
    </main>
  );
}

function MultiStepUnlabeledFixture() {
  const [viewerState, setViewerState] = useState<AskUserViewerState>('expanded');
  const [draft, setDraft] = useState<AskUserDraft | null>({
    requestId: 'multi-unlabeled',
    currentIndex: 2,
    answers: {
      q1: '按周汇总并保留摘要',
      q2: '仅提醒阻塞超过 24 小时的 PR',
    },
    confirmedKeys: ['q1', 'q2'],
    selectedLabels: [],
    customInput: '',
    showCustomInput: true,
    started: true,
  });
  return (
    <main className="mx-auto w-full max-w-[780px] min-w-0 p-4">
      <AskUserQuestionPrompt
        sessionId="question-evidence"
        workingDir="/project"
        pending={{
          requestId: 'multi-unlabeled',
          delivery: 'async',
          questions: [
            { id: 'q1', question: '周报汇总的频率与粒度？', options: [{ label: '按周汇总并保留摘要' }, { label: '每日简要播报' }] },
            { id: 'q2', question: '超期提醒的触发阈值？', options: [{ label: '仅提醒阻塞超过 24 小时的 PR' }, { label: '有新评论立即提醒' }] },
            {
              id: 'q3',
              question: '关于「PR 维护及合并」，是否需要同时覆盖你自己提交的 PR？',
              options: [
                { label: '(Recommended) 对齐 XDial + 轻量维护：同事 PR 全流程自动审核/催修/合入；你自己的 PR 继续交给各任务 /pr 心跳（防双写），但若超过 7 天无动静或冲突无心跳时做一次性低噪提醒' },
                { label: '严格对齐 XDial：只处理同事 PR，完全不介入你自己的 PR' },
                { label: '全部 PR 一起管：同事 PR 自动审核合并，你自己的开放 PR（无活跃 /pr 心跳时）也纳入统一审核、解决状态巡检并在满足门禁时合并' },
              ],
            },
            { id: 'q4', question: '静默时段是否延后通知？', options: [{ label: '夜间静默，次日早间汇总' }, { label: '保持实时通知' }] },
          ],
        }}
        onAnswer={forbid('answer multi-step')}
        draft={draft}
        onDraftChange={setDraft}
        viewerState={viewerState}
        onViewerStateChange={setViewerState}
      />
    </main>
  );
}

function AsyncQueueMultiFixture({ narrow }: { narrow: boolean }) {
  const [viewerState, setViewerState] = useState<AskUserViewerState>('expanded');
  const [selectedId, setSelectedId] = useState('queue-1');
  const [draft, setDraft] = useState<AskUserDraft | null>({
    requestId: 'queue-1',
    currentIndex: 1,
    answers: { s1: '灰度 10%' },
    confirmedKeys: ['s1'],
    selectedLabels: [],
    customInput: '',
    showCustomInput: false,
    started: true,
  });
  const pendingList = [
    {
      requestId: 'queue-1',
      delivery: 'async' as const,
      questions: [
        { id: 's1', header: '发布范围', question: '本批先发布到哪些环境？', options: [{ label: '灰度 10%' }, { label: '全量发布' }] },
        { id: 's2', header: '回滚策略', question: '若灰度期间错误率上升，是否自动回滚到上一个稳定版本？', options: [{ label: '自动回滚并通知' }, { label: '仅告警，等待人工确认' }] },
        { id: 's3', header: '通知群组', question: '发布完成后同步到哪个群？', options: [{ label: '发布值班群' }, { label: '不发送通知' }] },
      ],
    },
    {
      requestId: 'queue-2',
      delivery: 'async' as const,
      questions: [
        { id: 'b1', header: '权限核对', question: '是否允许本次巡检跳过归档仓库？', options: [{ label: '跳过归档仓库' }, { label: '包含全部仓库' }] },
      ],
    },
    ...(narrow ? Array.from({ length: 10 }, (_, index) => ({
      requestId: `queue-${index + 3}`,
      delivery: 'async' as const,
      questions: [{ id: 'check', header: `发布检查清单 · 第 ${index + 3} 批`, question: '是否通过当前批次的发布检查？' }],
    })) : []),
  ];
  const activePending = pendingList.find((item) => item.requestId === selectedId) ?? pendingList[0]!;
  return (
    <main className={`mx-auto w-full max-w-[760px] min-w-0 p-4 ${narrow ? 'fixed inset-x-0 bottom-0' : ''}`}>
      <AskUserQuestionPrompt
        sessionId="question-evidence"
        workingDir="/project"
        pending={activePending}
        pendingQuestions={pendingList}
        onSelectQuestion={setSelectedId}
        sourceContextTarget={{ clientId: 'msg-source-img', kind: 'image' }}
        onJumpToMessage={() => {}}
        onAnswer={forbid('answer async-queue')}
        draft={draft}
        onDraftChange={setDraft}
        viewerState={viewerState}
        onViewerStateChange={setViewerState}
      />
    </main>
  );
}

function HistoryFollowUpFixture() {
  return (
    <main className="mx-auto flex w-full max-w-[720px] flex-col gap-3 p-4">
      <AskUserQuestionBubble
        sessionId="question-evidence"
        message={{
          clientId: 'hist-unanswered-no-badge',
          role: 'ask_user',
          content: '',
          askUserRequestId: 'req-hist-1',
          askUserStatus: 'expired',
          askUserQuestions: [
            {
              id: 'q1',
              question: '是否保留当前草稿并继续执行后续发布检查？',
              options: [
                { label: '继续执行', description: '沿用当前配置跑完剩余检查。' },
                { label: '先暂停', description: '等确认新方案后再继续。' },
              ],
            },
          ],
          askUserAnswers: {},
        }}
        onFollowUp={() => true}
      />
      <AskUserQuestionBubble
        sessionId="question-evidence"
        message={{
          clientId: 'hist-partial-with-badges',
          role: 'ask_user',
          content: '',
          askUserRequestId: 'req-hist-2',
          askUserStatus: 'expired',
          askUserQuestions: [
            { id: 'p1', question: '确认构建渠道？' },
            { id: 'p2', question: '是否开启静默推送？', options: [{ label: '开启' }, { label: '关闭' }] },
          ],
          askUserAnswers: { p1: '内部 Beta 渠道' },
        }}
        followUpEntry={{ status: 'sent', clientId: 'msg-fu-2' }}
        sourceContextTarget={{ clientId: 'msg-src-2', kind: 'image' }}
        onJumpToMessage={() => {}}
        onFollowUp={() => true}
      />
    </main>
  );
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
  render: (ctx) => ctx.case === 'blocking-multi-compose' || ctx.case === 'blocking-back-supplement' ? <BlockingMultiComposeFixture /> : ctx.case === 'multi-step-unlabeled' ? <MultiStepUnlabeledFixture /> : ctx.case.startsWith('async-queue-') ? <AsyncQueueMultiFixture narrow={ctx.case === 'async-queue-narrow'} /> : ctx.case === 'history-followup' ? <HistoryFollowUpFixture /> : ctx.case === 'input-plan' ? <main className="w-full p-4"><PlanActionCard requestId="plan" onRespond={forbid('respond plan')} /></main> : ctx.case === 'unanswered' ? <main className="p-4"><AskUserQuestionBubble message={{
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
      askUserStatus: 'answered', askUserQuestions: [{ question: '你希望按哪一版调整？', options: [{ label: '可以，按这版实现' }] }],
      askUserAnswers: { '你希望按哪一版调整？': JSON.stringify(['可以，按这版实现', '按钮位置参考附图 MARK-B']) },
      askUserImages: [{ url: FIXTURE_IMAGE_B, mimeType: 'image/svg+xml', originalName: 'layout-b.png' }],
    }} />
  </main> : <Fixture question={String(ctx.data.question)} voice={ctx.data.voice === true} multi={ctx.data.multi === true}
    speakerFiltered={ctx.data.speakerFiltered === true} withdrawn={ctx.data.withdrawn === true} form={ctx.data.form === true} free={ctx.data.free === true} preview={ctx.data.preview === true} asyncImages={ctx.data.asyncImages === true} asyncRemote={ctx.data.asyncRemote === true} />,
});
