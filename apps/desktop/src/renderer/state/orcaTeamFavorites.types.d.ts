import type { OrcaSavedTeamsError } from '@cindy/maker-shared/orca-saved-teams';

export type { OrcaSavedTeam as OrcaTeamFavorite, OrcaTeamFavoriteMember } from '@cindy/maker-shared/orca-saved-teams';

export type OrcaTeamFavoriteWriteResult<T> = { ok: true; value: T } | OrcaSavedTeamsError;
