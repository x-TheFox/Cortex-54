-- ADR-122: the support channel. Bug reports from the app and messages from getsavant.pro/contact share one queue of
-- references (SAV-TKT-XXXXXX). Never the raw IP (a salted hash, for the hourly limit) and never a raw licence key.
CREATE TABLE IF NOT EXISTS support_reports (
  ref TEXT PRIMARY KEY,                 -- SAV-TKT-XXXXXX, unique across both tables
  created_at INTEGER NOT NULL,          -- epoch ms UTC
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  topic TEXT NOT NULL DEFAULT 'bug',
  priority INTEGER NOT NULL DEFAULT 0,
  email TEXT,                           -- optional reply address the user typed
  app_version TEXT,
  os TEXT,
  metadata_only INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',        -- first part of the user's note (the whole one is in bundle)
  bundle TEXT NOT NULL,                 -- the redacted diagnostic bundle, exactly as the user saw it (≤ 256 KB)
  ip TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS support_reports_open ON support_reports(status, created_at);
CREATE INDEX IF NOT EXISTS support_reports_ip ON support_reports(ip, created_at);

CREATE TABLE IF NOT EXISTS support_contacts (
  ref TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  topic TEXT NOT NULL CHECK (topic IN ('bug', 'billing', 'withdrawal', 'security', 'enterprise', 'general')),
  priority INTEGER NOT NULL DEFAULT 0,
  email TEXT NOT NULL,
  message TEXT NOT NULL,
  licence_hash TEXT,                    -- SHA-256 (hex) of the order or licence key, never the key
  source TEXT NOT NULL DEFAULT 'web',   -- web | app
  ip TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS support_contacts_open ON support_contacts(status, created_at);
CREATE INDEX IF NOT EXISTS support_contacts_ip ON support_contacts(ip, created_at);
