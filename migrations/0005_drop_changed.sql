-- Quiet drops now ask each Shopify shop "what changed since the last check" in one request (src/drops/quiet.ts), which covers every bottle it sells,
-- so the list of 100 pages looked at one by one is no longer needed.
ALTER TABLE drop_quiet ADD COLUMN newest INTEGER NOT NULL DEFAULT 0; -- ms, the last change already handled; 0 = not asked yet
UPDATE drop_quiet SET host = '', seen = '{}', next_at = 0 WHERE shopify = 1; -- host: look up again, now with www. where the shop uses it
DROP TABLE drop_hot;
