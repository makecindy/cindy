import { useEffect, useState } from 'react';

export function useSessionHistorySearch(openSearch: string | null, request: string | null) {
  const [searchOpen, setSearchOpen] = useState(openSearch === '1');
  useEffect(() => {
    if (openSearch === '1') setSearchOpen(true);
  }, [openSearch, request]);
  return [searchOpen, setSearchOpen] as const;
}
