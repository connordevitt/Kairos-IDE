-- 0031-device-settings: a paired phone's own settings (KAI-306, additive).
-- Tests: services/kairosd/test/device-settings.test.mjs.
-- Numbered at merge in landing order; renumber if another lane lands 0031 first.
--   reported_json  the values the phone last reported, by key. Only keys of the closed list in
--                  packages/domain/src/device-settings.ts; never the phone's raw storage.
--   pending_json   changes made on the Mac that the phone has not confirmed, by key:
--                  { "value": ..., "set_at": Unix ms, "revision": the change that set it }.
--   revision       counts the Mac's changes; the phone names the one it applied.
-- The row is created by the phone's first report and deleted when the device is revoked.
CREATE TABLE device_settings (
  device_id TEXT PRIMARY KEY REFERENCES devices(device_id) ON DELETE RESTRICT,
  reported_json TEXT NOT NULL,
  reported_at TEXT NOT NULL,                  -- RFC 3339 UTC text, as the other M12 tables
  pending_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)
);
