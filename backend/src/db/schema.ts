import { Database } from 'bun:sqlite'
import { logger } from '../utils/logger'
import { mkdirSync } from 'fs'
import { dirname } from 'path'
import { runMigrations } from './migrations'

export function initializeDatabase(dbPath: string = './data/opencode.db'): Database {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  // 동시 읽기/쓰기 충돌(database is locked) 완화: WAL + busy timeout
  try {
    db.exec('PRAGMA journal_mode=WAL;')
    db.exec('PRAGMA busy_timeout=5000;')
    db.exec('PRAGMA synchronous=NORMAL;')
    db.exec('PRAGMA foreign_keys=ON;')
  } catch {}
  
  db.run(`
    CREATE TABLE IF NOT EXISTS repos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_url TEXT,
      local_path TEXT NOT NULL,
      branch TEXT,
      default_branch TEXT,
      clone_status TEXT NOT NULL,
      cloned_at INTEGER NOT NULL,
      last_pulled INTEGER,
      opencode_config_name TEXT,
      is_worktree BOOLEAN DEFAULT FALSE,
      is_local BOOLEAN DEFAULT FALSE,
      skill_auto_update BOOLEAN DEFAULT FALSE,
      skill_auto_review BOOLEAN DEFAULT FALSE
    );
    
    CREATE INDEX IF NOT EXISTS idx_repo_clone_status ON repos(clone_status);

    -- 루트 이동/리네임 전의 절대 디렉터리 별칭. 세션 리스트는 현재 경로 +
    -- 별칭 경로들의 opencode 세션을 병합하므로 루트를 바꿔도 목록이 뜬다.
    CREATE TABLE IF NOT EXISTS directory_aliases (
      old_dir TEXT PRIMARY KEY,
      repo_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dir_alias_repo ON directory_aliases(repo_id);
    
    CREATE TABLE IF NOT EXISTS user_preferences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL DEFAULT 'default',
      preferences TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(user_id)
    );
    
    CREATE INDEX IF NOT EXISTS idx_user_id ON user_preferences(user_id);
    
    CREATE TABLE IF NOT EXISTS opencode_configs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL DEFAULT 'default',
      config_name TEXT NOT NULL,
      config_content TEXT NOT NULL,
      is_default BOOLEAN DEFAULT FALSE,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(user_id, config_name)
    );
    
    CREATE INDEX IF NOT EXISTS idx_opencode_user_id ON opencode_configs(user_id);
    CREATE INDEX IF NOT EXISTS idx_opencode_default ON opencode_configs(user_id, is_default);
    
    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      action TEXT NOT NULL,
      command TEXT,
      prompt TEXT,
      cron TEXT NOT NULL,
      enabled BOOLEAN DEFAULT TRUE,
      last_run_at INTEGER,
      active_from INTEGER,
      active_until INTEGER,
      agent TEXT,
      model TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    
    CREATE INDEX IF NOT EXISTS idx_schedules_repo ON schedules(repo_id);
    
    CREATE TABLE IF NOT EXISTS permission_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id INTEGER,
      permission TEXT NOT NULL,
      pattern TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    
    CREATE INDEX IF NOT EXISTS idx_permission_rules_repo ON permission_rules(repo_id);

    CREATE TABLE IF NOT EXISTS command_runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      repo_id INTEGER,
      command_name TEXT NOT NULL,
      args TEXT,
      directory TEXT,
      message_id TEXT,
      status TEXT NOT NULL DEFAULT 'started',
      origin TEXT NOT NULL DEFAULT 'ui',
      kind TEXT DEFAULT 'command',
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      created_at INTEGER NOT NULL,
      registry_sha TEXT,
      target_hash TEXT,
      opencode_version TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_command_runs_session ON command_runs(session_id);
    CREATE INDEX IF NOT EXISTS idx_command_runs_repo ON command_runs(repo_id);
    CREATE INDEX IF NOT EXISTS idx_command_runs_started ON command_runs(started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_command_runs_repo_started ON command_runs(repo_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS untracked_suggestions (
      id TEXT PRIMARY KEY,
      repo_id INTEGER,
      directory TEXT,
      command_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      track_path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      run_id TEXT,
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_untracked_repo ON untracked_suggestions(repo_id);
    CREATE INDEX IF NOT EXISTS idx_untracked_status ON untracked_suggestions(status);

    CREATE TABLE IF NOT EXISTS session_status (
      session_id TEXT PRIMARY KEY,
      directory TEXT NOT NULL,
      repo_id INTEGER,
      status TEXT NOT NULL DEFAULT 'idle',
      pending_permissions INTEGER NOT NULL DEFAULT 0,
      is_cancelled INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_status_directory ON session_status(directory);
    CREATE INDEX IF NOT EXISTS idx_session_status_status ON session_status(status);

    CREATE TABLE IF NOT EXISTS exposed_commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      command_name TEXT NOT NULL,
      expose_name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      session_mode TEXT NOT NULL DEFAULT 'new',
      title_template TEXT NOT NULL DEFAULT '',
      pinned_session_id TEXT,
      args_template TEXT NOT NULL DEFAULT '',
      example_args TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_exposed_enabled ON exposed_commands(enabled);

    -- sessionId → repoId 정본 매핑 (S1: opencode directory와 무관한 세션 귀속).
    -- 세션 생성 시 1회 기록(first-write-wins), 기존 세션은起動 백필.
    CREATE TABLE IF NOT EXISTS session_repo_map (
      session_id TEXT PRIMARY KEY,
      repo_id INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_repo_map_repo ON session_repo_map(repo_id);

    -- 알림 오버라이드 (전역 user_preferences → 레포 → 세션 순 상속, NULL=상속).
    -- 프론트 localStorage에서 이전한 단일 진실 통로. skill_*는 프론트 큐 발송용으로만 쓴다.
    CREATE TABLE IF NOT EXISTS notify_overrides (
      scope TEXT NOT NULL,
      target TEXT NOT NULL,
      push_enabled INTEGER,
      sound_enabled INTEGER,
      sound_on_cancel_enabled INTEGER,
      skill_auto_enabled INTEGER,
      skill_review_enabled INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope, target)
    );

    -- 세션 전용 permission auto-approve 룰 (프론트 localStorage에서 이전).
    -- repo_id 없이 세션에만 적용, 레포/전역 룰보다 우선한다.
    CREATE TABLE IF NOT EXISTS session_permission_rules (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      permission TEXT NOT NULL,
      pattern TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_permission_rules_session ON session_permission_rules(session_id);

    -- 알림 라벨 판단용 세션별 마지막 사용자 액션 (재시작 이후에도 유지).
    -- last_send_at: 새 전송(enqueue·직접전송), last_abort_at: 중단 보고.
    CREATE TABLE IF NOT EXISTS notify_state (
      session_id TEXT PRIMARY KEY,
      last_send_at INTEGER NOT NULL DEFAULT 0,
      last_abort_at INTEGER NOT NULL DEFAULT 0
    );

    -- 공동편집 자동 이름 발급 카운터 (user1, user2, … — 재시작해도 이어짐).
    CREATE TABLE IF NOT EXISTS collab_name_seq (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      next INTEGER NOT NULL DEFAULT 1
    );
    INSERT OR IGNORE INTO collab_name_seq (id, next) VALUES (1, 1);

    -- B0-6: opencode idle인데 part가 running으로 남은 고아 표시 (우리 DB에만 기록).
    CREATE TABLE IF NOT EXISTS reconcile_orphans (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      part_id TEXT NOT NULL,
      tool TEXT NOT NULL DEFAULT '',
      command TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      observed_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, part_id)
    );
   
   `)
  
  runMigrations(db)
  
  // Force database file creation by performing a write
  db.prepare('INSERT OR IGNORE INTO user_preferences (user_id, preferences, updated_at) VALUES (?, ?, ?)')
    .run('default', '{}', Date.now())
  
  logger.info('Database initialized successfully')
  
  return db
}
