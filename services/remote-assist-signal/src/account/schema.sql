CREATE TABLE IF NOT EXISTS ra_accounts (
  id uuid PRIMARY KEY, email text UNIQUE NOT NULL, password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), verified_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz, disabled_at timestamptz
);
CREATE TABLE IF NOT EXISTS ra_devices (
  public_key text PRIMARY KEY, device_code text NOT NULL CHECK (device_code ~ '^[0-9]{9}$'),
  account_id uuid NOT NULL REFERENCES ra_accounts ON DELETE CASCADE,
  name text NOT NULL, kind text NOT NULL CHECK (kind IN ('windows','android')),
  created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz
);
CREATE INDEX IF NOT EXISTS ra_devices_owner ON ra_devices(account_id);
CREATE TABLE IF NOT EXISTS ra_sessions (
  token_hash text PRIMARY KEY, account_id uuid NOT NULL REFERENCES ra_accounts ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  device_key text REFERENCES ra_devices(public_key) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ra_sessions_owner ON ra_sessions(account_id);
CREATE TABLE IF NOT EXISTS ra_email_codes (
  email text NOT NULL, purpose text NOT NULL CHECK (purpose IN ('register','reset')),
  code_hash text NOT NULL, expires_at timestamptz NOT NULL, attempts int NOT NULL DEFAULT 0,
  PRIMARY KEY (email,purpose)
);
CREATE TABLE IF NOT EXISTS ra_challenges (
  challenge_hash text PRIMARY KEY, token_hash text NOT NULL REFERENCES ra_sessions ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS ra_limits (
  bucket text PRIMARY KEY, hits int NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS ra_audit (
  id bigserial PRIMARY KEY, account_id uuid REFERENCES ra_accounts ON DELETE SET NULL,
  action text NOT NULL, outcome text NOT NULL, actor text, subject text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ra_audit_account ON ra_audit(account_id,id DESC);
CREATE TABLE IF NOT EXISTS ra_login_failures (
  account_key text PRIMARY KEY, failures int NOT NULL DEFAULT 0,
  window_start timestamptz NOT NULL DEFAULT now(), last_failure timestamptz NOT NULL DEFAULT now(), retry_at timestamptz
);
