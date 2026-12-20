import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  expandHomePrefix,
  resolveClearFlowBackupDir,
  resolveClearFlowDataDir,
  resolveClearFlowDbPath,
} from '../../src/infra/index.ts';

describe('ClearFlow default data path resolution', () => {
  const fakeHome = path.resolve('/mock-home/alice');
  const fakeTmp = path.resolve('/mock-tmp');

  it('defaults data dir, db path, and backup dir to $HOME/.clearflow', () => {
    const env: NodeJS.ProcessEnv = {};
    const dataDir = resolveClearFlowDataDir({ env, homeDir: fakeHome });
    const dbPath = resolveClearFlowDbPath({ env, homeDir: fakeHome });
    const backupDir = resolveClearFlowBackupDir({ dbPath, env, homeDir: fakeHome, tmpDir: fakeTmp });

    assert.equal(dataDir, path.join(fakeHome, '.clearflow'));
    assert.equal(dbPath, path.join(fakeHome, '.clearflow', 'clearflow.db'));
    assert.equal(backupDir, path.join(fakeHome, '.clearflow', 'backups'));
  });

  it('respects CLEARFLOW_DATA_DIR and expands ~ prefix', () => {
    const env: NodeJS.ProcessEnv = {
      CLEARFLOW_DATA_DIR: '~/.clearflow-work',
    };
    const dbPath = resolveClearFlowDbPath({ env, homeDir: fakeHome });
    const backupDir = resolveClearFlowBackupDir({ dbPath, env, homeDir: fakeHome, tmpDir: fakeTmp });

    assert.equal(dbPath, path.resolve(path.join(fakeHome, '.clearflow-work', 'clearflow.db')));
    assert.equal(backupDir, path.resolve(path.join(fakeHome, '.clearflow-work', 'backups')));
  });

  it('gives CLEARFLOW_DB_PATH precedence over CLEARFLOW_DATA_DIR', () => {
    const env: NodeJS.ProcessEnv = {
      CLEARFLOW_DATA_DIR: '~/.clearflow-ignored',
      CLEARFLOW_DB_PATH: '~/custom-ledger/my.db',
    };
    const dbPath = resolveClearFlowDbPath({ env, homeDir: fakeHome });
    const backupDir = resolveClearFlowBackupDir({ dbPath, env, homeDir: fakeHome, tmpDir: fakeTmp });

    assert.equal(dbPath, path.resolve(path.join(fakeHome, 'custom-ledger', 'my.db')));
    assert.equal(backupDir, path.resolve(path.join(fakeHome, 'custom-ledger', 'backups')));
  });

  it('keeps :memory: and file: sqlite URIs untouched and uses tmpDir for memory backups', () => {
    const memDb = resolveClearFlowDbPath({ dbPath: ':memory:', env: {}, homeDir: fakeHome });
    const memBackupDir = resolveClearFlowBackupDir({
      dbPath: memDb,
      env: {},
      homeDir: fakeHome,
      tmpDir: fakeTmp,
    });
    const uriDb = resolveClearFlowDbPath({
      env: { CLEARFLOW_DB_PATH: 'file::memory:?cache=shared' },
      homeDir: fakeHome,
    });

    assert.equal(memDb, ':memory:');
    assert.equal(memBackupDir, path.join(fakeTmp, 'clearflow-memory-backups'));
    assert.equal(uriDb, 'file::memory:?cache=shared');
  });

  it('respects explicit options and CLEARFLOW_BACKUP_DIR override', () => {
    const env: NodeJS.ProcessEnv = {
      CLEARFLOW_DB_PATH: '~/from-env.db',
      CLEARFLOW_BACKUP_DIR: '~/env-backups',
    };

    const dbPath = resolveClearFlowDbPath({
      dbPath: '~/explicit.db',
      env,
      homeDir: fakeHome,
    });
    const envBackup = resolveClearFlowBackupDir({
      dbPath,
      env,
      homeDir: fakeHome,
      tmpDir: fakeTmp,
    });
    const explicitBackup = resolveClearFlowBackupDir({
      dbPath,
      backupDir: '~/explicit-backups',
      env,
      homeDir: fakeHome,
      tmpDir: fakeTmp,
    });

    assert.equal(dbPath, path.resolve(path.join(fakeHome, 'explicit.db')));
    assert.equal(envBackup, path.resolve(path.join(fakeHome, 'env-backups')));
    assert.equal(explicitBackup, path.resolve(path.join(fakeHome, 'explicit-backups')));
  });

  it('expands ~ alone and leaves non-tilde paths untouched', () => {
    assert.equal(expandHomePrefix('~', fakeHome), fakeHome);
    assert.equal(expandHomePrefix('~/sub/file.db', fakeHome), path.join(fakeHome, 'sub/file.db'));
    assert.equal(expandHomePrefix('~\\sub\\file.db', fakeHome), path.join(fakeHome, 'sub\\file.db'));
    assert.equal(expandHomePrefix('/abs/path.db', fakeHome), '/abs/path.db');
  });
});
