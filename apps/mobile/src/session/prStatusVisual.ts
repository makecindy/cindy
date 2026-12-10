import {
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  type LucideIcon,
} from 'lucide-react-native';
import type { PrStatusKind } from '@cindy/maker-shared';
import type { ThemeColors } from '@/theme';

export function prStatusVisual(
  kind: PrStatusKind | null,
  colors: ThemeColors,
  conflicts?: boolean | null,
): { Icon: LucideIcon; color: string } {
  switch (kind) {
    case 'merged':
      return { Icon: GitMerge, color: colors.prMerged };
    case 'closed':
      return { Icon: GitPullRequestClosed, color: colors.statusError };
    case 'draft':
      return { Icon: GitPullRequestDraft, color: colors.textTertiary };
    case 'open':
      return {
        Icon: GitPullRequest,
        color: conflicts === true ? colors.warningFg : colors.statusDone,
      };
    default:
      return { Icon: GitPullRequest, color: colors.textTertiary };
  }
}
