import { createContext, useContext } from 'react';

export const ReviewPreviewScopeContext = createContext<string>('');

export function useReviewPreviewScope(): string {
  return useContext(ReviewPreviewScopeContext);
}
