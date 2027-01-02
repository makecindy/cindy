import { createContext, useContext, useLayoutEffect, useState, type Dispatch, type ReactElement, type ReactNode, type SetStateAction } from 'react';

const PreviewContext = createContext<Dispatch<SetStateAction<ReactElement | null>> | null>(null);

export function HomeDrawerPreviewHost({ children, visible }: { children: ReactNode; visible: boolean }) {
  const [preview, setPreview] = useState<ReactElement | null>(null);
  return <PreviewContext.Provider value={setPreview}>
    {children}
    {visible ? preview : null}
  </PreviewContext.Provider>;
}

export function HomeDrawerPreview({ children }: { children: ReactElement }) {
  const setPreview = useContext(PreviewContext);
  useLayoutEffect(() => {
    if (!setPreview) return;
    setPreview(children);
    return () => setPreview(current => current === children ? null : current);
  }, [children, setPreview]);
  return setPreview ? null : children;
}
