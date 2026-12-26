import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SquareCode } from 'lucide-react';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { useTaskEditor } from '@/state/taskEditor';
import { shouldShowOpenPathError, TASK_EDITORS } from '../../../shared/openPathResult';

interface Props {
  ownerId: string | null;
  directory: string | null;
  remote: boolean;
}

export function TaskEditorButton({ ownerId, directory, remote }: Props) {
  const { t } = useTranslation();
  const editor = useTaskEditor(ownerId);
  const [opening, setOpening] = useState(false);
  const targetVersion = useRef(0);
  useLayoutEffect(() => {
    setOpening(false);
    return () => { targetVersion.current++; };
  }, [ownerId, directory, editor, remote]);
  if (!editor || !directory || remote || window.electronAPI?.platform !== 'darwin' || window.electronAPI.hostClientMode) return null;
  const name = TASK_EDITORS[editor];
  const label = t('settings.taskEditor.open', { editor: name });
  const open = async () => {
    const owner = getDataOwnerGeneration();
    if (opening || owner.dataOwnerId !== ownerId) return;
    const version = targetVersion.current;
    setOpening(true);
    try {
      const result = await window.electronAPI.openPath(directory, editor);
      if (version === targetVersion.current && isDataOwnerGenerationCurrent(owner) && shouldShowOpenPathError(result)) {
        toast.error(t('settings.taskEditor.openFailed', { editor: name }));
      }
    } finally {
      if (version === targetVersion.current) setOpening(false);
    }
  };
  return (
    <Tip text={label} side="top">
      <button
        type="button"
        aria-label={label}
        disabled={opening}
        onClick={() => void open()}
        className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--button-secondary-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-wait"
      >
        <SquareCode size={14} />
      </button>
    </Tip>
  );
}
