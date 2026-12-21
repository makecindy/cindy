import type { PublisherAudienceUnresolved } from '../../../../shared/pluginPublisher';
import { AudienceEditor } from '../../plugin/audience/AudienceEditor';
import type { AudienceDraft } from '@cindy/plugin-protocol/audience-draft';

export function SkillAudienceField({
  draft,
  onChange,
  disabled = false,
  unresolved,
}: {
  draft: AudienceDraft;
  onChange: (draft: AudienceDraft) => void;
  disabled?: boolean;
  unresolved?: readonly PublisherAudienceUnresolved[];
}) {
  return (
    <AudienceEditor
      draft={draft}
      onChange={onChange}
      disabled={disabled}
      unresolved={unresolved}
      api={window.electronAPI.pluginAuthor}
    />
  );
}
