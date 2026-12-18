import { LegendList, type LegendListProps } from '@legendapp/list/react-native';
import type { FileBrowserGridItem } from '@/session/fileBrowserGrid';

type GridProps = Pick<LegendListProps<FileBrowserGridItem>,
  'contentContainerStyle' | 'ListEmptyComponent' | 'refreshControl' | 'renderItem'
> & {
  data: FileBrowserGridItem[];
  directoryKey: string;
  numColumns: number;
};

const fileKey = (item: FileBrowserGridItem) => item.key;

export function FileBrowserGridList({ directoryKey, ...props }: GridProps) {
  return (
    <LegendList
      {...props}
      key={directoryKey}
      keyExtractor={fileKey}
      extraData={props.renderItem}
      maintainVisibleContentPosition
    />
  );
}
