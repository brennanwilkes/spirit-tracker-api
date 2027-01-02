-- Listings the fast lane just saved, for the minutes until the site is rebuilt (src/fresh.ts). Rows are index.json rows of the tracker repo.
CREATE TABLE fresh_rows (
  store    TEXT NOT NULL,
  category TEXT NOT NULL,
  url      TEXT NOT NULL,
  at       INTEGER NOT NULL, -- ms, time of the data commit
  row      TEXT NOT NULL,
  PRIMARY KEY (store, category, url)
) WITHOUT ROWID;
