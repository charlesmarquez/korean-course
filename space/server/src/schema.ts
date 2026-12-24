import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const kv = sqliteTable("kv", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// Marks from the model, so the same answer to the same question is never asked twice. mark is null when no usable mark came back.
export const marks = sqliteTable("ai_marks", {
  key: text("key").primaryKey(),
  question: text("question").notNull(),
  answer: text("answer").notNull(),
  mark: text("mark"),
  version: integer("version").notNull(),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
});

// Conversations with the live teacher. messages is JSON, oldest first. opening finds a question that was asked before.
export const talks = sqliteTable("ai_talks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  opening: text("opening").notNull(),
  title: text("title").notNull(),
  about: text("about"),
  messages: text("messages").notNull(),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
});

// One row per call to the teacher, only to count them.
export const talkCalls = sqliteTable("ai_talk_calls", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
});

// Hand it in: the model's marks, answers to arguments and briefs, saved so the same request is never asked twice.
// kind is mark, argue, brief or trial. result is null when no usable answer came back. The learner's own text is also kept in course.handin.
export const handins = sqliteTable("ai_handins", {
  key: text("key").primaryKey(),
  kind: text("kind").notNull(),
  input: text("input").notNull(),
  result: text("result"),
  version: integer("version").notNull(),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
});

// How long each model call took and whether it gave a usable answer. No words from the call, so it can go in a report.
export const calls = sqliteTable("ai_calls", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  ok: integer("ok", { mode: "boolean" }).notNull(),
  ms: integer("ms").notNull(),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
});
