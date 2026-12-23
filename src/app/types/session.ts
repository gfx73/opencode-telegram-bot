export interface SessionInfo {
  id: string;
  title: string;
  directory: string;
}

export interface CachedSessionDirectory {
  worktree: string;
  lastUpdated: number;
}

export interface SessionDirectoryProject {
  /** Real OpenCode projectID, or a virtual `dir_<hash>` id for a cached-only directory. */
  id: string;
  worktree: string;
  name: string;
  lastUpdated: number;
}

export interface SessionDirectoryCacheInfo {
  version: 1;
  lastSyncedUpdatedAt: number;
  directories: CachedSessionDirectory[];
}
