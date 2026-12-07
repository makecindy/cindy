import { createContext, useContext } from 'react';

export type AskCardAuth = {
  getAccessToken(): Promise<string | null>;
  refreshAccessToken(): Promise<string | null>;
  apiFetch(path: string, opts: object): Promise<unknown>;
};

export const AskCardAuthContext = createContext<AskCardAuth | null>(null);

export function useAskCardAuth(): AskCardAuth | null {
  return useContext(AskCardAuthContext);
}
