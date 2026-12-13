import { View, type ViewProps } from 'react-native';

export interface ComposerFrameProps extends ViewProps {
  expanded: boolean;
  unframed?: boolean;
  entryTransitionId?: string;
  onEntryTransitionComplete?(): void;
  expandToken?: string;
}

export const nativeComposerFrameAvailable = false;

export function ComposerFrame({ expanded: _expanded, unframed: _unframed, entryTransitionId: _entry, onEntryTransitionComplete: _complete, expandToken: _expand, ...props }: ComposerFrameProps) {
  return <View {...props} />;
}
