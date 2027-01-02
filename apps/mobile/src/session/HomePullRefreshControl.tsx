import { useCallback, useState } from 'react';
import { RefreshControl, type RefreshControlProps } from 'react-native';

type Props = Omit<RefreshControlProps, 'refreshing' | 'onRefresh'> & {
  onOpenSearch?: () => void;
  onRefresh(): Promise<void>;
  refreshing?: boolean;
};

export function HomePullRefreshControl({ onOpenSearch, onRefresh, refreshing, ...props }: Props) {
  const [pending, setPending] = useState<Promise<void> | null>(null);
  const pull = useCallback(() => {
    if (onOpenSearch) {
      onOpenSearch();
      return;
    }
    const request = onRefresh();
    setPending(request);
    const finish = () => setPending(current => current === request ? null : current);
    void request.then(finish, finish);
  }, [onOpenSearch, onRefresh]);
  return <RefreshControl {...props} refreshing={refreshing || pending !== null} onRefresh={pull} />;
}
