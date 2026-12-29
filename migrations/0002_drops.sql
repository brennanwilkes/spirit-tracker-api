-- What the drop watcher (src/drops/) saw. No secondary indexes: each entry would be another counted write.

CREATE TABLE drop_mailbox (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  uid_validity INTEGER NOT NULL,
  last_uid     INTEGER NOT NULL
);

CREATE TABLE drop_mail (
  uid_validity INTEGER NOT NULL,
  uid          INTEGER NOT NULL,
  store        TEXT NOT NULL,    -- '' = not sent to a spirit+<store> address
  subject      TEXT NOT NULL,
  received_at  INTEGER NOT NULL, -- ms, Gmail's own arrival time
  seen_at      INTEGER NOT NULL, -- ms, when the watcher read it
  done_at      INTEGER,          -- ms, when the last link was followed; NULL = links left
  link_count   INTEGER NOT NULL,
  pending      TEXT NOT NULL,    -- JSON [url, ...] still to follow, in mail order
  stalls       INTEGER NOT NULL DEFAULT 0, -- rounds in which no link could be followed
  products     TEXT NOT NULL,    -- JSON [[key, state, price, rarity, name] | [key], ...]; one element = not in our data
  error        TEXT,
  PRIMARY KEY (uid_validity, uid)
) WITHOUT ROWID;

CREATE TABLE drop_watch (
  store      TEXT NOT NULL,
  url        TEXT NOT NULL,
  added_at   INTEGER NOT NULL,
  until_at   INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0,
  retry_at   INTEGER NOT NULL DEFAULT 0, -- not before this, after a refusal
  last       TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (store, url)
) WITHOUT ROWID;

-- One row per change of a watched page.
CREATE TABLE drop_look (
  store TEXT NOT NULL,
  url   TEXT NOT NULL,
  at    INTEGER NOT NULL,
  look  TEXT NOT NULL, -- JSON, see Look in src/drops/look.ts
  PRIMARY KEY (store, url, at)
) WITHOUT ROWID;
