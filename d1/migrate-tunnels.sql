-- Remote D1 Migration: Add tunnels table for EdgeNet Web Tunnel
CREATE TABLE IF NOT EXISTS tunnels (
  slug TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT,
  local_target TEXT,
  access_mode TEXT NOT NULL DEFAULT 'public',
  access_password TEXT,
  status TEXT NOT NULL DEFAULT 'offline',
  request_count INTEGER NOT NULL DEFAULT 0,
  last_connected_at INTEGER,
  last_active_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tunnels_user ON tunnels (user_id);
