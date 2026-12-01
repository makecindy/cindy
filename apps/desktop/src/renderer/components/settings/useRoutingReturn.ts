/**
 * 从智能路由点某个供应商进到它的供应商页时的「返回智能路由」(2026-11-28 用户裁决)：
 * 记下点进来时右栏选中的是谁；只在右栏还显示着它时给返回入口，用户自己换了别的选中项、或回到了智能路由，这一趟就结束。
 *
 * 离开智能路由是一次过渡(设置页换页签用 startTransition)：选中项先变，`routing` 晚一拍才变假。所以「回到了智能路由」
 * 只在确实离开过之后才算，不能一看到 `routing` 还是真就把这一趟清掉(那样返回入口永远出不来)。
 */
import { useCallback, useEffect, useState } from 'react';

export function useRoutingReturn(routing: boolean, selectionKey: string): {
  /** 右栏上方该不该显示「返回智能路由」。 */
  shown: boolean;
  /** 从智能路由打开了一个供应商：`key` 是打开后的选中项。 */
  begin(key: string): void;
  /** 用户点了返回。 */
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
