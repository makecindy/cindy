import { Fragment, useLayoutEffect, useMemo, useRef, type ReactElement, type RefObject } from 'react';
import { FlatList, View, type FlatListProps, type NativeScrollEvent } from 'react-native';

export function usePreviewPager<T>(list: RefObject<FlatList<T> | null>, index: number, width: number, alignOnSelection = false) {
  const layout = useRef({ width, index, resizing: false });
  useLayoutEffect(() => {
    const state = layout.current;
    if (state.width !== width) state.resizing = true;
    state.width = width;
    state.index = index;
    if (state.resizing || alignOnSelection) list.current?.scrollToOffset({ animated: false, offset: index * width });
  }, [list, width, index, alignOnSelection]);
  return useMemo(() => ({
    onContentSizeChange() {
      const state = layout.current;
      if (state.resizing) list.current?.scrollToOffset({ animated: false, offset: state.width * state.index });
    },
    beginPaging() { layout.current.resizing = false; },
    accepts(event: NativeScrollEvent) {
      return !layout.current.resizing && layout.current.width === width &&
        (!event.layoutMeasurement || Math.abs(event.layoutMeasurement.width - width) < 1);
    },
  }), [list, width]);
}

export function PreviewPager<T>({
  data, listRef, pageIndex, pageWidth, isVideo, keyExtractor, renderItem, embedded, ...props
}: Omit<FlatListProps<T>, 'data' | 'keyExtractor' | 'renderItem'> & {
  data: readonly T[];
  embedded?: boolean;
  listRef: RefObject<FlatList<T> | null>;
  pageIndex: number;
  pageWidth: number;
  isVideo(item: T): boolean;
  keyExtractor(item: T, index: number): string;
  renderItem(row: { item: T; index: number }): ReactElement;
}) {
  if (embedded) return data[pageIndex] ? renderItem({ item: data[pageIndex], index: pageIndex }) : null;
  const video = (index: number) => index >= 0 && index < data.length && isVideo(data[index]);
  const pin = video(pageIndex);
  const start = video(pageIndex - 1) ? pageIndex - 1 : pageIndex;
  const end = video(pageIndex + 1) ? pageIndex + 1 : pageIndex;
  return <FlatList
    {...props} ref={listRef} data={data} keyExtractor={keyExtractor}
    removeClippedSubviews={false}
    ListHeaderComponent={pin ? <>
      {data.slice(start, end + 1).map((item, offset) => (
        <Fragment key={keyExtractor(item, start + offset)}>{renderItem({ item, index: start + offset })}</Fragment>
      ))}
    </> : undefined}
    ListHeaderComponentStyle={{
      position: 'absolute', top: 0, bottom: 0, left: start * pageWidth, zIndex: 1,
      flexDirection: 'row', width: (end + 1 - start) * pageWidth,
    }}
    renderItem={row => pin && row.index >= start && row.index <= end
      ? <View pointerEvents="none" style={{ width: pageWidth }} />
      : renderItem(row)}
  />;
}
