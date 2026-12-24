CREATE TABLE IF NOT EXISTS ai_handins (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  input TEXT NOT NULL,
  result TEXT,
  version INTEGER NOT NULL,
  at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS ai_handins_at ON ai_handins (at);
