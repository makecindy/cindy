import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  createFileBrowserMediaResolver,
  type FileBrowserMediaDeps,
  type FileBrowserMediaResolver,
} from './fileBrowserMedia';

export function useFileBrowserMedia(deps: FileBrowserMediaDeps, scope: string): FileBrowserMediaResolver['resolve'] {
  const depsRef = useRef(deps);
  useLayoutEffect(() => {
    depsRef.current = deps;
  });
  const media = useMemo(() => createFileBrowserMediaResolver(() => depsRef.current), [scope]);
  useEffect(() => () => media.release(), [media]);
  return media.resolve;
}
