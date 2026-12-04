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
CREATE INDEX IF NOT EXISTS ra_audit_created ON ra_audit(created_at);
CREATE TABLE IF NOT EXISTS ra_login_failures (
  account_key text PRIMARY KEY, failures int NOT NULL DEFAULT 0,
  window_start timestamptz NOT NULL DEFAULT now(), last_failure timestamptz NOT NULL DEFAULT now(), retry_at timestamptz
);

CREATE TABLE IF NOT EXISTS ra_grants (
  id uuid PRIMARY KEY, account_id uuid NOT NULL REFERENCES ra_accounts ON DELETE CASCADE,
  controller_key text NOT NULL REFERENCES ra_devices(public_key) ON DELETE CASCADE,
  target_key text NOT NULL REFERENCES ra_devices(public_key) ON DELETE CASCADE,
  permission text NOT NULL CHECK (permission IN ('view','control')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (controller_key<>target_key), UNIQUE(account_id,controller_key,target_key)
);
CREATE TABLE IF NOT EXISTS ra_leases (
  id uuid PRIMARY KEY, grant_id uuid NOT NULL REFERENCES ra_grants ON DELETE CASCADE, session_id text NOT NULL,
  permission text NOT NULL CHECK (permission IN ('view','control')),
  controller_token_hash text NOT NULL REFERENCES ra_sessions(token_hash) ON DELETE CASCADE,
  target_token_hash text NOT NULL REFERENCES ra_sessions(token_hash) ON DELETE CASCADE,
  controller_connection uuid NOT NULL, target_connection uuid NOT NULL,
  controller_key text NOT NULL, target_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), controller_until timestamptz NOT NULL, target_until timestamptz NOT NULL,
  UNIQUE(grant_id,session_id)
);
CREATE INDEX IF NOT EXISTS ra_leases_csession ON ra_leases(controller_token_hash);
CREATE INDEX IF NOT EXISTS ra_leases_tsession ON ra_leases(target_token_hash);
CREATE INDEX IF NOT EXISTS ra_leases_cconnection ON ra_leases(controller_connection);
CREATE INDEX IF NOT EXISTS ra_leases_tconnection ON ra_leases(target_connection);

CREATE OR REPLACE FUNCTION ra_notify_lease_end() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('ra_lease_revoked', json_build_object('leaseId',OLD.id,'sessionId',OLD.session_id,
    'controllerKey',OLD.controller_key,'targetKey',OLD.target_key,
    'controllerConnection',OLD.controller_connection,'targetConnection',OLD.target_connection)::text);
  RETURN OLD;
END;
$$;
CREATE OR REPLACE TRIGGER ra_lease_deleted AFTER DELETE ON ra_leases FOR EACH ROW EXECUTE FUNCTION ra_notify_lease_end();

CREATE OR REPLACE FUNCTION ra_revoke_account_access() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  DELETE FROM ra_grants WHERE account_id=NEW.id;
  DELETE FROM ra_sessions WHERE account_id=NEW.id;
  DELETE FROM ra_email_codes WHERE email=NEW.email;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER ra_account_access_changed AFTER UPDATE OF password_hash, disabled_at ON ra_accounts
  FOR EACH ROW WHEN (OLD.password_hash IS DISTINCT FROM NEW.password_hash OR
    (NEW.disabled_at IS NOT NULL AND OLD.disabled_at IS DISTINCT FROM NEW.disabled_at))
  EXECUTE FUNCTION ra_revoke_account_access();

CREATE TABLE IF NOT EXISTS ra_human_proofs (key text PRIMARY KEY, expires_at timestamptz NOT NULL);
