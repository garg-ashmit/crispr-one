-- Up Migration
-- A tile can also appear in the top bar, and can offer a "my data" download link on the Account page.
ALTER TABLE service_tiles
  ADD COLUMN show_in_nav boolean NOT NULL DEFAULT false,
  ADD COLUMN data_label  text,
  ADD COLUMN data_url    text CHECK (data_url IS NULL OR data_url ~ '^https?://');

UPDATE service_tiles SET show_in_nav = true, data_label = 'My AuthBahn data' WHERE slug = 'authbahn';

-- Down Migration
ALTER TABLE service_tiles DROP COLUMN show_in_nav, DROP COLUMN data_label, DROP COLUMN data_url;
