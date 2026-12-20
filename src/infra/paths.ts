import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DATA_DIR_NAME = '.clearflow';
export const DEFAULT_DB_FILENAME = 'clearflow.db';
export const DEFAULT_BACKUP_SUBDIR = 'backups';

export interface ResolveDataDirOptions {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface ResolveDbPathOptions extends ResolveDataDirOptions {
  dbPath?: string;
}

export interface ResolveBackupDirOptions {
  dbPath: string;
  backupDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  tmpDir?: string;
}

export function isMemorySqlitePath(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.startsWith('file::memory:');
}

export function expandHomePrefix(rawPath: string, homeDir: string = os.homedir()): string {
  if (rawPath === '~') {
    return homeDir;
  }
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function resolveClearFlowDataDir(options?: ResolveDataDirOptions): string {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const explicit = options?.dataDir?.trim();
  if (explicit) {
    return path.resolve(expandHomePrefix(explicit, homeDir));
  }
  const fromEnv = env.CLEARFLOW_DATA_DIR?.trim();
  if (fromEnv) {
    return path.resolve(expandHomePrefix(fromEnv, homeDir));
  }
  return path.join(homeDir, DEFAULT_DATA_DIR_NAME);
}

export function resolveClearFlowDbPath(options?: ResolveDbPathOptions): string {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const candidate = options?.dbPath?.trim() || env.CLEARFLOW_DB_PATH?.trim();

  if (candidate) {
    if (isMemorySqlitePath(candidate) || candidate.startsWith('file:')) {
      return candidate;
    }
    return path.resolve(expandHomePrefix(candidate, homeDir));
  }

  const dataDir = resolveClearFlowDataDir({
    dataDir: options?.dataDir,
    env,
    homeDir,
  });
  return path.join(dataDir, DEFAULT_DB_FILENAME);
}

export function resolveClearFlowBackupDir(options: ResolveBackupDirOptions): string {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const tmpDir = options.tmpDir ?? os.tmpdir();
  const candidate = options.backupDir?.trim() || env.CLEARFLOW_BACKUP_DIR?.trim();

  if (candidate) {
    return path.resolve(expandHomePrefix(candidate, homeDir));
  }

  if (isMemorySqlitePath(options.dbPath)) {
    return path.join(tmpDir, 'clearflow-memory-backups');
  }

  return path.join(path.dirname(path.resolve(options.dbPath)), DEFAULT_BACKUP_SUBDIR);
}
