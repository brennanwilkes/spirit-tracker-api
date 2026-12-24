-- Every index entry is another counted write on D1, so there are no secondary indexes: all queries start from user_id.

CREATE TABLE user_bottles (
  user_id    TEXT NOT NULL,
  sku        TEXT NOT NULL,
  favourite  INTEGER NOT NULL DEFAULT 0 CHECK (favourite IN (0, 1)),
  sampled    INTEGER NOT NULL DEFAULT 0 CHECK (sampled IN (0, 1)),
  score      REAL,             -- NULL = not scored; 0 is a real score
  updated_at INTEGER NOT NULL, -- ms
  PRIMARY KEY (user_id, sku)
) WITHOUT ROWID;

-- A row here = this user's lists were copied from KV (or the account was made after the move).
CREATE TABLE user_state (
  user_id     TEXT PRIMARY KEY,
  imported_at INTEGER NOT NULL
) WITHOUT ROWID;

-- MCP edits, for undo. "before" = JSON of each touched bottle's values before and after.
CREATE TABLE change_log (
  user_id    TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  change_id  TEXT NOT NULL,
  source     TEXT NOT NULL,
  summary    TEXT NOT NULL,
  rows       INTEGER NOT NULL,
  before     TEXT NOT NULL,
  undone_at  INTEGER,
  PRIMARY KEY (user_id, changed_at, change_id)
) WITHOUT ROWID;

-- Apps the user disconnected in Settings. KV can keep serving their tokens for a while, so every tool call and renewal checks here.
CREATE TABLE disconnected_app (
  user_id         TEXT NOT NULL,
  grant_id        TEXT NOT NULL,
  disconnected_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, grant_id)
) WITHOUT ROWID;

CREATE TABLE daily_count (
  day  TEXT NOT NULL,
  name TEXT NOT NULL,
  n    INTEGER NOT NULL,
  PRIMARY KEY (day, name)
) WITHOUT ROWID;
