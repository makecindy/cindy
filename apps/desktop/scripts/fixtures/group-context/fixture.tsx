import { useEffect } from 'react';
import { ctx, mountPage } from '../../ui-page/harness';
import GroupContextDialog from '../../../src/renderer/features/bots/GroupContextDialog';
import { refreshBotGroups } from '../../../src/renderer/features/bots/botGroupStore';
import { getDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';

function Preview() {
  useEffect(refreshBotGroups, []);
  return <GroupContextDialog request={{
    sessionId: 'demo',
    owner: getDataOwnerGeneration(),
    selectedIds: ctx.case === 'selected' ? ['answer'] : undefined,
    items: [
      { type: 'message', key: 'question', message: { clientId: 'question', role: 'user', content: '下周的产品演示还差哪些准备工作？' } },
      { type: 'message', key: 'answer', message: { clientId: 'answer', role: 'assistant', content: '演示文稿已完成。请确认演示设备，再安排一次全流程彩排。' } },
    ],
  }} onClose={() => {}} />;
}

void mountPage({
  host: () => ({
    maker: {
      listBotGroups: async () => ({ ok: true, groups: [{
        id: 'design', name: '产品设计组', serverBacked: true, members: [
          { botId: 'demo', name: 'Ada', status: 'active', avatar: '', avatarColor: 'gray', isSelf: true },
        ], replyMode: 'mentioned', speakingMode: 'auto',
        organizerBotId: null, projectDir: null, lastMessage: null, speakingBotIds: [], planningBotId: null,
        openPlan: null, createdAt: 1, updatedAt: 1,
      }] }),
    },
  }),
  render: () => <Preview />,
});
