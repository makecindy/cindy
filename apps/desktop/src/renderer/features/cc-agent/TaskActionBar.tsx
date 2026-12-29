import { RemoteSessionLoading } from './RemoteSessionLoading';

export function TaskActionBar({ syncing }: { syncing: boolean }) {
  return (
    <div className="shrink-0 bg-content-area group-has-[[data-task-corner-actions]:not(:empty)]/chat-main:min-h-9">
      {syncing && <RemoteSessionLoading compact reserveCornerActions />}
    </div>
  );
}
