-- Up Migration
-- Content Portal's token values (owner and operator; C1). Only the RULES change: no row of the append-only ledger is edited, so tokens already
-- earned keep the amount they were earned at. New earns use the new amounts.
UPDATE rules SET amount_per_unit = 3, updated_at = now() WHERE reason = 'upload_approved';
INSERT INTO rules (reason, kind, amount_per_unit, max_quantity) VALUES ('upload_effort', 'earn', 1, 1) ON CONFLICT (reason) DO NOTHING;
-- The public client id 'content-portal' is what the ledger uses today as the caller; 'content-portal-ledger' is the confidential service client planned for it (C2).
INSERT INTO client_reasons (client_id, reason) VALUES
  ('content-portal', 'upload_effort'),
  ('content-portal-ledger', 'upload_approved'),
  ('content-portal-ledger', 'upload_effort')
ON CONFLICT DO NOTHING;

-- Down Migration
DELETE FROM client_reasons WHERE client_id = 'content-portal-ledger' OR (client_id = 'content-portal' AND reason = 'upload_effort');
DELETE FROM rules WHERE reason = 'upload_effort';
UPDATE rules SET amount_per_unit = 5, updated_at = now() WHERE reason = 'upload_approved';
