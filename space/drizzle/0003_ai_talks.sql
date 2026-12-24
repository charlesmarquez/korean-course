CREATE TABLE IF NOT EXISTS ai_talks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  opening TEXT NOT NULL,
  title TEXT NOT NULL,
  about TEXT,
  messages TEXT NOT NULL,
  at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS ai_talks_opening ON ai_talks (opening);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS ai_talk_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL
);
