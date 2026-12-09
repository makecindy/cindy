import { useCallback, useEffect, useState } from 'react';

export function useRoutingReturn(routing: boolean, selectionKey: string): {
  shown: boolean;
  begin(key: string): void;
  end(): void;
} {
  const [trip, setTrip] = useState<{ key: string; left: boolean } | null>(null);
  useEffect(() => {
    if (!trip) return;
    if (routing ? trip.left : trip.key !== selectionKey) setTrip(null);
    else if (!routing && !trip.left) setTrip({ ...trip, left: true });
  }, [routing, trip, selectionKey]);
  const begin = useCallback((key: string) => setTrip({ key, left: false }), []);
  const end = useCallback(() => setTrip(null), []);
  return { shown: !routing && trip !== null && trip.key === selectionKey, begin, end };
}
