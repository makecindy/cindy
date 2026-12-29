import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { AttentionDot } from '../../../src/renderer/components/sidebar/AttentionDot';
import { ClearLocalUnread } from '../../../src/renderer/components/sidebar/ClearLocalUnread';
import { useLocalUnreadSource } from '../../../src/renderer/components/sidebar/localUnread';

function SidebarFixture() {
  const [updated, setUpdated] = useState(false);
  const items = new Map<string, string | null>([
    ['group', updated ? 'second' : 'first'], ['task', 'done'], ['pending', null],
  ]);
  if (!updated) items.set('mate', 'reply');
  const hidden = useLocalUnreadSource(items);
  return (
    <div className="h-full bg-sidebar p-3 text-13 text-foreground">
      <div className="flex items-center justify-end"><ClearLocalUnread /></div>
      {Object.entries({ mate: 'Mira', group: 'Design', task: 'Weekly report', pending: 'Review request' }).map(([id, name]) => (
        <div key={id} className="flex h-9 items-center justify-between px-2">
          {name}
          {items.has(id) && !hidden.has(id) && (
            <span className="flex" data-mark={id}><AttentionDot tone={id === 'pending' ? 'awaiting' : 'done'} /></span>
          )}
        </div>
      ))}
      <button hidden data-arrival onClick={() => setUpdated(true)} />
      <ToastContainer />
    </div>
  );
}

mountPage({
  host: () => {
    setDataOwnerGeneration('fixture');
    return {};
  },
  render: () => <SidebarFixture />,
});
