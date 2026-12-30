-- Up Migration
-- An admin can switch an app button to "Coming soon" without touching the app itself (STAFF_API S12). No row = the button follows the address setting.
CREATE TABLE app_switches (
  app_id     text PRIMARY KEY CHECK (app_id ~ '^[a-z0-9][a-z0-9-]{0,40}$'),
  state      text NOT NULL CHECK (state IN ('on', 'soon')),
  changed_by uuid REFERENCES users (id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE app_switches;
