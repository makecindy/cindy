export const MAIN_CONFIRMATION_REQUEST_CHANNEL = 'window-confirmation:request';
export const MAIN_CONFIRMATION_DISMISSED_CHANNEL = 'window-confirmation:dismissed';
export const MAIN_CONFIRMATION_ANSWER_CHANNEL = 'window-confirmation:answer';
export const MAIN_CONFIRMATION_READY_CHANNEL = 'window-confirmation:ready';

export type MainConfirmationChoice = 'confirm' | 'tertiary' | 'cancel';

export type MainConfirmationVariant = 'default' | 'destructive';

export interface MainConfirmationRequest {
  requestId: string;
  title: string;
  message?: string;
  detail?: string;
  confirmText?: string;
  cancelText?: string;
  tertiaryText?: string;
  confirmVariant?: MainConfirmationVariant;
  showCancel?: boolean;
  notice?: boolean;
}

export interface MainConfirmationApi {
  onRequest(listener: (request: MainConfirmationRequest) => void): () => void;
  onDismissed(listener: (requestId: string) => void): () => void;
  answer(requestId: string, choice: MainConfirmationChoice): Promise<boolean>;
  notifyReady(ready: boolean): void;
}

export function isMainConfirmationChoice(value: unknown): value is MainConfirmationChoice {
  return value === 'confirm' || value === 'tertiary' || value === 'cancel';
}
