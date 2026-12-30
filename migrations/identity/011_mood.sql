-- Up Migration
-- A mood: one emoji from a small fixed set and up to 40 characters. It stays until the person changes or removes it (no end time).
ALTER TABLE users
  ADD COLUMN mood_emoji text CHECK (mood_emoji IS NULL OR mood_emoji IN ('😀', '😴', '📚', '🎯', '💻', '🎮', '🎧', '🍕', '🏃', '🤒', '🎉', '🧘')),
  ADD COLUMN mood_text  text CHECK (mood_text IS NULL OR char_length(mood_text) <= 40);

-- Down Migration
ALTER TABLE users DROP COLUMN mood_emoji, DROP COLUMN mood_text;
