export interface ProjectsRootState {
  path: string;
  source: 'setting' | 'inferred' | 'default';
  exists: boolean;
}

export interface PreparedProjectFromTask {
  suggestedName: string;
  root: ProjectsRootState;
  movesFiles: boolean;
}

export interface CreateProjectFromTaskInput {
  sessionId: string;
  name: string;
  parentDir: string;
  remember: boolean;
}

export interface CreateProjectFromTaskResult {
  workingDir: string;
  session: { workingDir: string | null; projectDir: string | null };
  movedEntries: number;
}
