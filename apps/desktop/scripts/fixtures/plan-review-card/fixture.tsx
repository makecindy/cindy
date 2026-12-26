import { mountPage } from '../../ui-page/harness';
import { PlanViewerCard } from '../../../src/renderer/components/new-chat/PlanViewerCard';

mountPage({
  render: (ctx) => (
    <PlanViewerCard
      pending={{ requestId: 'review', plan: '# 发布检查\n\n1. 核对版本号\n2. 运行测试', planFilePath: '/demo/plan.md' }}
      viewerState={ctx.case === 'edit' ? 'edit' : 'expanded'}
      workingDir="/demo"
      lastExpandedState="expanded"
      onStateChange={() => {}}
    />
  ),
});
