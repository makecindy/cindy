import { mountPage } from '../../ui-page/harness';
import { BotGroupSpeakerInteraction, type BotGroupLiveSpeaker } from '../../../src/renderer/features/bots/BotGroupLiveStatus';

const sessionRule = {
  type: 'addRules', behavior: 'allow', destination: 'session',
  rules: [{ toolName: 'Bash', ruleContent: 'pnpm:*' }],
};
const permission = (requestId: string, command: string) => ({
  pendingPermission: { requestId, toolName: 'Bash', input: { command }, suggestions: [sessionRule] },
});
const question = (requestId: string, text: string, options: string[]) => ({
  pendingAskUser: { requestId, questions: [{ question: text, multiSelect: false, options: options.map((label) => ({ label })) }] },
});
const lanes = {
  default: {
    aster: [permission('aster-1', 'pnpm build'), permission('aster-2', 'pnpm test')],
    juno: [permission('juno-1', 'pnpm lint')],
  },
  question: {
    aster: [question('aster-1', '先整理哪一部分？', ['产品说明', '常见问题'])],
    juno: [question('juno-1', '周报发到哪里？', ['群里', '邮箱'])],
  },
};

const speaker = (id: string, name: string, avatar: string) => ({
  member: { botId: id, name, avatar, avatarColor: '', status: 'active' },
  displayName: name, sessionId: id, activity: 'reply', isSelfRequested: true, executionId: id, executionStatus: 'running',
}) as unknown as BotGroupLiveSpeaker;

void mountPage({
  route: '/bots/groups/fixture-group',
  render: (ctx) => {
    Object.assign(window, { __groupLanes: lanes[ctx.case === 'question' ? 'question' : 'default'], __groupResponses: [] });
    return (
      <main data-ui-page-subject className="flex h-screen flex-col overflow-auto bg-[var(--surface)] p-5 text-[var(--text-primary)]">
        <article tabIndex={-1} data-earlier-message className="text-14 outline-none">今天的进度我晚点再看。</article>
        <section data-lane="aster"><BotGroupSpeakerInteraction speaker={speaker('aster', 'Aster', '🧪')} /></section>
        <section data-lane="juno"><BotGroupSpeakerInteraction speaker={speaker('juno', 'Juno', '🪴')} /></section>
      </main>
    );
  },
});
