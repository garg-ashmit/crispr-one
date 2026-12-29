-- Up Migration
-- Plain-language text per entry, written by the calling app and shown to the member (AuthBahn: "You were the first to report ...").
ALTER TABLE transactions ADD COLUMN message text CHECK (message IS NULL OR char_length(message) <= 300);
ALTER TABLE token_activity ADD COLUMN message text;

-- Down Migration
ALTER TABLE token_activity DROP COLUMN message;
ALTER TABLE transactions DROP COLUMN message;
