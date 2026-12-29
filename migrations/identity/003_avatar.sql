-- Up Migration
-- Profile photo: the object lives in S3-compatible storage (key <env>/crisper-one/<yyyy>/<uuid>); only its key is stored here.
ALTER TABLE users ADD COLUMN avatar_key text, ADD COLUMN avatar_updated_at timestamptz;

-- Down Migration
ALTER TABLE users DROP COLUMN avatar_key, DROP COLUMN avatar_updated_at;
