-- ============================================================================
-- YRC SYS 2.0 — Kristu Jayanti University (KJU), Bengaluru
-- Migration 023: Platform-wide Maintenance Mode Configuration
-- ============================================================================

CREATE TABLE IF NOT EXISTS maintenance_mode_config (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE),
  is_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  headline VARCHAR(200) NOT NULL DEFAULT 'Humanity Never Stops. Neither Do We.',
  description TEXT NOT NULL DEFAULT 'We''re working behind the scenes to make your YRC experience even better. New improvements are taking shape, and we''ll be back shortly.',
  footer VARCHAR(160) NOT NULL DEFAULT 'KRISTU JAYANTI UNIVERSITY · YOUTH RED CROSS',
  maintenance_reason VARCHAR(500),
  expected_return_at TIMESTAMPTZ,
  enabled_by UUID REFERENCES users(id) ON DELETE SET NULL,
  enabled_at TIMESTAMPTZ,
  disabled_by UUID REFERENCES users(id) ON DELETE SET NULL,
  disabled_at TIMESTAMPTZ,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_maintenance_headline_nonempty CHECK (CHAR_LENGTH(BTRIM(headline)) >= 3),
  CONSTRAINT chk_maintenance_description_nonempty CHECK (CHAR_LENGTH(BTRIM(description)) >= 10),
  CONSTRAINT chk_maintenance_footer_nonempty CHECK (CHAR_LENGTH(BTRIM(footer)) >= 2)
);

INSERT INTO maintenance_mode_config (id)
VALUES (TRUE)
ON CONFLICT (id) DO NOTHING;
