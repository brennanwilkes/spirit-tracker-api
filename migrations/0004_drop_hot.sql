-- Written only when something changes, not at every look.
-- Sold-out pages the site build expects to restock (src/drops/hot.ts). The list is replaced every hour from lookup/hot.json.
CREATE TABLE drop_hot (
  store      TEXT NOT NULL,
  url        TEXT NOT NULL,
  name       TEXT NOT NULL,
  score      REAL NOT NULL,
  retry_at   INTEGER NOT NULL DEFAULT 0, -- not before this, after a refusal
  in_stock   INTEGER,                    -- the last definite answer; NULL = not looked yet
  changed_at INTEGER NOT NULL DEFAULT 0, -- when in_stock last changed
  PRIMARY KEY (store, url)
) WITHOUT ROWID;
