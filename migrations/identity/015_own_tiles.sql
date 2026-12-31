-- Up Migration
-- Admins can add their own app buttons (STAFF_API S13). Such a button is "own": only these may be changed or removed through the API.
ALTER TABLE service_tiles ADD COLUMN own boolean NOT NULL DEFAULT false;

-- Down Migration
ALTER TABLE service_tiles DROP COLUMN own;
