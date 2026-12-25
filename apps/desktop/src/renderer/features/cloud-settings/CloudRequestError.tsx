import { Button } from '@/components/ui/button';

export function CloudRequestError({
  message,
  retryLabel,
  onRetry,
  disabled = false,
}: {
  message: string;
  retryLabel?: string;
  onRetry?(): void;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 text-11 text-[var(--settings-section-desc)]">
      <span>{message}</span>
      {onRetry && retryLabel && (
        <Button variant="secondary" size="sm" compact type="button" disabled={disabled} onClick={onRetry}>
          {retryLabel}
        </Button>
      )}
    </div>
  );
}
