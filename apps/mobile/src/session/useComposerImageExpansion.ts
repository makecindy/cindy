import { useCallback, useEffect, useRef, useState } from "react";

export function useComposerImageExpansion(
  imageCount: number,
  imageSelectionRevision: number,
) {
  const previousSelectionRevision = useRef(imageSelectionRevision);
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    if (
      imageSelectionRevision !== previousSelectionRevision.current ||
      imageCount === 0
    ) {
      setCollapsed(false);
    }
    previousSelectionRevision.current = imageSelectionRevision;
  }, [imageCount, imageSelectionRevision]);
  const collapse = useCallback(() => setCollapsed(true), []);
  return { active: imageCount > 0 && !collapsed, collapse };
}
