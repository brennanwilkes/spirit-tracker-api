-- The fast lane: bottles handed to spirit-tracker's fast_lane.yaml, and a permanent record of why a drop was or was not caught
-- (scripts/why_missed.mjs reads it; Worker logs are gone after 3 days).

ALTER TABLE drop_mailbox ADD COLUMN last_run_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE drop_mail ADD COLUMN elsewhere TEXT NOT NULL DEFAULT '[]'; -- JSON [url, ...]: where the links went that are no product page
ALTER TABLE drop_watch ADD COLUMN known INTEGER NOT NULL DEFAULT 0;    -- 1 = a bottle we already track, so a spirit
ALTER TABLE drop_watch ADD COLUMN in_stock INTEGER NOT NULL DEFAULT 0; -- the last definite answer; a refusal leaves it alone

-- One row each time a watched bottle came in stock. Kept for good.
CREATE TABLE drop_handoff (
  id       INTEGER PRIMARY KEY,
  store    TEXT NOT NULL,
  url      TEXT NOT NULL,
  seen_at  INTEGER NOT NULL,
  sighting TEXT,               -- JSON for tools/apply_sightings.mjs; NULL = the page gave no price, so only the store scan can save it
  sent_at  INTEGER,            -- when GitHub accepted it
  error    TEXT
);

-- Stores due a whole-store scan.
CREATE TABLE drop_scan (
  store   TEXT PRIMARY KEY,
  next_at INTEGER NOT NULL,
  drop_at INTEGER              -- NULL = one scan after a newsletter; else the last drop, which the scans follow for a day
) WITHOUT ROWID;

-- Everything else worth knowing later: gaps between runs, scans started, refusals by GitHub, mailbox errors, pages not watched.
CREATE TABLE drop_log (
  id     INTEGER PRIMARY KEY,
  at     INTEGER NOT NULL,
  store  TEXT NOT NULL,
  what   TEXT NOT NULL,
  detail TEXT NOT NULL
);

-- Quiet drops (src/drops/quiet.ts): what each shop's newest products were at the last check.
CREATE TABLE drop_quiet (
  store   TEXT PRIMARY KEY,
  host    TEXT NOT NULL DEFAULT '',  -- '' = not probed yet
  shopify INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  seen    TEXT NOT NULL DEFAULT '{}' -- JSON { handle: 1 in stock | 0 }, newest first
) WITHOUT ROWID;
