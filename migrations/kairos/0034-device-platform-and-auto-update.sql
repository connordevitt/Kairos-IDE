-- 0034-device-platform-and-auto-update: KAI-343 (the maintainer, 2026-12-21).
--   devices.platform                structured mobile/companion platform ('iphone', 'ipad', 'android',
--                                   'browser', or NULL for legacy rows inferred from label).
--   peer_settings.auto_update_peers automatically update connected peers/nodes after a drain succeeds
--                                   (default on).
-- Forward only, additive only (M5 section 7).
ALTER TABLE devices ADD COLUMN platform TEXT CHECK (platform IS NULL OR platform IN ('iphone', 'ipad', 'android', 'browser'));
ALTER TABLE peer_settings ADD COLUMN auto_update_peers INTEGER NOT NULL DEFAULT 1 CHECK (auto_update_peers IN (0, 1));
