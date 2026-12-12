import { useEffect, useState } from 'react';

import { MermaidLightbox } from '@/components/chat/MermaidLightbox';

import {
  MERMAID_LIGHTBOX_EVENT,
  type MermaidLightboxOpenDetail,
} from './markdownMermaidLivePreview';

export function MermaidLightboxHost() {
  const [detail, setDetail] = useState<MermaidLightboxOpenDetail | null>(null);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const next = (ev as CustomEvent<MermaidLightboxOpenDetail>).detail;
      if (next?.svg) setDetail(next);
    };
    window.addEventListener(MERMAID_LIGHTBOX_EVENT, onOpen);
    return () => window.removeEventListener(MERMAID_LIGHTBOX_EVENT, onOpen);
  }, []);

  if (detail == null) return null;
  return (
    <MermaidLightbox
      svg={detail.svg}
      source={detail.source}
      onClose={() => setDetail(null)}
    />
  );
}
