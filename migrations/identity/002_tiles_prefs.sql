-- Up Migration
-- The apps shown on the Crisper One home page, and per-user notification preferences.

CREATE TABLE service_tiles (
  slug           text PRIMARY KEY CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,40}$'),
  name           text NOT NULL,
  description    text NOT NULL,
  icon           text NOT NULL DEFAULT 'app',
  -- Where the tile goes once status = 'live'. Must be http(s) so a tile can never carry a script URL.
  url            text CHECK (url IS NULL OR url ~ '^https?://'),
  -- A user needs ONE of these roles to see the tile (admins see everything). Empty means everyone.
  required_roles text[] NOT NULL DEFAULT '{}',
  status         text NOT NULL DEFAULT 'coming_soon' CHECK (status IN ('coming_soon', 'live', 'hidden')),
  sort_order     int NOT NULL DEFAULT 100,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'live' OR url IS NOT NULL)
);

-- Every app starts as "coming soon". To connect one later: UPDATE service_tiles SET status = 'live', url = 'https://...' WHERE slug = '...';
INSERT INTO service_tiles (slug, name, description, icon, required_roles, sort_order) VALUES
  ('content-portal', 'Content portal', 'Upload, browse and download study material.', 'content-portal', '{}', 10),
  ('moderation',     'Moderation',     'Review uploads. Only shown to moderators.',    'moderation',     '{moderator}', 20),
  ('authbahn',       'AuthBahn',       'Campus access sessions. Spend tokens for time and speed.', 'authbahn', '{}', 30),
  ('files',          'Files',          'Campus-only Nextcloud storage.',               'files',          '{}', 40),
  ('git',            'Git',            'College git for your projects.',               'git',            '{}', 50),
  ('hosting',        'Hosting',        'Rent hosting for your app with tokens.',       'hosting',        '{}', 60);

CREATE TABLE user_preferences (
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  key        text NOT NULL CHECK (key IN ('token_changes', 'upload_reviews', 'new_signins')),
  enabled    boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

-- Down Migration
DROP TABLE user_preferences, service_tiles;
