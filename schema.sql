PRAGMA foreign_keys = ON;

-- 0. 用户表（单人默认使用 'default'；后期扩展多用户时无需任何表结构迁移）
CREATE TABLE IF NOT EXISTS users (
    id           TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    pin_hash     TEXT DEFAULT '',
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO users (id, display_name) VALUES ('default', '默认用户');

-- 1. 2026 上海高考考纲词表（全局共享只读词库，含原书例句与词组/辨析笔记）
CREATE TABLE IF NOT EXISTS words (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    seq_id          INTEGER NOT NULL UNIQUE,
    unit            INTEGER NOT NULL,
    initial_letter  TEXT NOT NULL,
    word            TEXT NOT NULL,
    phonetic        TEXT DEFAULT '',
    raw_translation TEXT DEFAULT '',
    meanings_json   TEXT NOT NULL,
    definition_en   TEXT DEFAULT '',
    exchange_json   TEXT DEFAULT '{}',
    examples_json   TEXT DEFAULT '[]',
    notes_json      TEXT DEFAULT '[]',
    collins         INTEGER DEFAULT 0,
    oxford          INTEGER DEFAULT 0,
    bnc             INTEGER DEFAULT 0,
    frq             INTEGER DEFAULT 0,
    pdf_page        INTEGER DEFAULT 0
);

-- 2. 学习进度表：按 user_id 隔离，快速刷词(quick)与深度自评(deep)双轨独立，错题本与星标互通
CREATE TABLE IF NOT EXISTS word_progress (
    user_id                TEXT NOT NULL DEFAULT 'default' REFERENCES users(id) ON DELETE CASCADE,
    word_id                INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
    -- 共享标记（同一用户的双轨模式间互通参考）
    is_starred             INTEGER NOT NULL DEFAULT 0,
    in_wrong_book          INTEGER NOT NULL DEFAULT 0,
    wrong_from_quick       INTEGER NOT NULL DEFAULT 0,
    wrong_from_deep        INTEGER NOT NULL DEFAULT 0,
    user_notes             TEXT DEFAULT '',
    -- 轨道 A：快速刷词模式（四选一 / 拼写）
    quick_status           TEXT NOT NULL DEFAULT 'new'
                           CHECK (quick_status IN ('new', 'learning', 'mastered')),
    quick_correct          INTEGER NOT NULL DEFAULT 0,
    quick_wrong            INTEGER NOT NULL DEFAULT 0,
    quick_streak           INTEGER NOT NULL DEFAULT 0,
    quick_ease             REAL NOT NULL DEFAULT 2.5,
    quick_interval         INTEGER NOT NULL DEFAULT 0,
    quick_next_review_at   TEXT,
    quick_last_reviewed_at TEXT,
    -- 轨道 B：深度自评模式（熟词生义全义项核对）
    deep_status            TEXT NOT NULL DEFAULT 'new'
                           CHECK (deep_status IN ('new', 'learning', 'mastered')),
    deep_correct           INTEGER NOT NULL DEFAULT 0,
    deep_wrong             INTEGER NOT NULL DEFAULT 0,
    deep_streak            INTEGER NOT NULL DEFAULT 0,
    deep_ease              REAL NOT NULL DEFAULT 2.5,
    deep_interval          INTEGER NOT NULL DEFAULT 0,
    deep_next_review_at    TEXT,
    deep_last_reviewed_at  TEXT,
    PRIMARY KEY (user_id, word_id)
);

-- 3. 跨设备状态表（按 user_id 隔离，记录各模式上次新背断点、默认词数、口音偏好）
CREATE TABLE IF NOT EXISTS app_state (
    user_id             TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    last_new_seq_quick  INTEGER NOT NULL DEFAULT 0,
    last_new_seq_deep   INTEGER NOT NULL DEFAULT 0,
    default_batch_size  INTEGER NOT NULL DEFAULT 40,
    preferred_accent    TEXT NOT NULL DEFAULT 'uk' CHECK (preferred_accent IN ('uk', 'us')),
    updated_at          TEXT
);

INSERT OR IGNORE INTO app_state (user_id, last_new_seq_quick, last_new_seq_deep, default_batch_size, preferred_accent)
VALUES ('default', 0, 0, 40, 'uk');

-- 4. 考察批次历史表（按 user_id 隔离）
CREATE TABLE IF NOT EXISTS quiz_sessions (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id           TEXT NOT NULL DEFAULT 'default' REFERENCES users(id) ON DELETE CASCADE,
    track             TEXT NOT NULL DEFAULT 'quick' CHECK (track IN ('quick', 'deep')),
    task_type         TEXT NOT NULL DEFAULT 'new' CHECK (task_type IN ('new', 'review')),
    quiz_mode         TEXT NOT NULL DEFAULT 'meaning' CHECK (quiz_mode IN ('meaning', 'spell', 'mixed')),
    scope_label       TEXT NOT NULL,
    total_count       INTEGER NOT NULL DEFAULT 0,
    correct_count     INTEGER NOT NULL DEFAULT 0,
    started_at        TEXT NOT NULL,
    finished_at       TEXT
);

-- 5. 逐题作答明细表（按 user_id 隔离）
CREATE TABLE IF NOT EXISTS quiz_records (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         TEXT NOT NULL DEFAULT 'default' REFERENCES users(id) ON DELETE CASCADE,
    session_id      INTEGER NOT NULL REFERENCES quiz_sessions(id) ON DELETE CASCADE,
    word_id         INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
    track           TEXT NOT NULL DEFAULT 'quick' CHECK (track IN ('quick', 'deep')),
    quiz_type       TEXT NOT NULL CHECK (quiz_type IN ('meaning', 'spell')),
    user_answer     TEXT DEFAULT '',
    is_correct      INTEGER NOT NULL CHECK (is_correct IN (0, 1)),
    is_retry        INTEGER NOT NULL DEFAULT 0,
    used_audio_hint INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_words_seq ON words(seq_id);
CREATE INDEX IF NOT EXISTS idx_words_unit ON words(unit);
CREATE INDEX IF NOT EXISTS idx_words_letter ON words(initial_letter);
CREATE INDEX IF NOT EXISTS idx_words_word ON words(word);
CREATE INDEX IF NOT EXISTS idx_prog_u_wrong ON word_progress(user_id, in_wrong_book);
CREATE INDEX IF NOT EXISTS idx_prog_u_star ON word_progress(user_id, is_starred);
CREATE INDEX IF NOT EXISTS idx_prog_u_q_status ON word_progress(user_id, quick_status);
CREATE INDEX IF NOT EXISTS idx_prog_u_q_review ON word_progress(user_id, quick_next_review_at);
CREATE INDEX IF NOT EXISTS idx_prog_u_d_status ON word_progress(user_id, deep_status);
CREATE INDEX IF NOT EXISTS idx_prog_u_d_review ON word_progress(user_id, deep_next_review_at);
CREATE INDEX IF NOT EXISTS idx_sess_user ON quiz_sessions(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_rec_session ON quiz_records(session_id);
CREATE INDEX IF NOT EXISTS idx_rec_user_word ON quiz_records(user_id, word_id);
