import { defineAction, z, type ActionsModule } from "@hatch/space-sdk";
import { and, count, desc, eq, gte, inArray, isNotNull, ne, sql } from "drizzle-orm";
import * as schema from "./schema";
import { openDesk, saveDesk } from "./desk";
import { DAILY, keyOf, Mark, secondOpinion, VERSION } from "./marker";
import { About, Message, reply, TALK_DAILY, TALK_VERSION } from "./teacher";
import { courseStatus, mergeSave, SAVE_KEYS, APP_VERSION } from "./save";
import { argueIt, argueKey, Argument, Brief, briefIt, briefKey, Criterion, HANDIN_DAILY, HANDIN_VERSION, Level, markIt, markKey, Mark as HandinMark } from "./handin";
import { TRIAL } from "./trial";
import { LESSONS, report } from "./facts";
import { REPORT_DAILY, writeReport } from "./report";
import { steady, type Model } from "./steady";

const TRIAL_DAILY = 100; // trial calls a day, apart from the learner's own
const Problem = z.enum(["failed", "limit", "used", "unknown"]).nullable();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;
const dbOf = (ctx: { db: () => unknown }): Db => ctx.db();
// Calls in the last 24 hours, failed ones included. Saved answers are reused and cost nothing
async function handinCalls(db: Db, trial: boolean) {
  const [n] = await db.select({ n: count() }).from(schema.handins).where(and(gte(schema.handins.at, new Date(Date.now() - 864e5)), trial ? eq(schema.handins.kind, "trial") : ne(schema.handins.kind, "trial")));
  return n?.n ?? 0;
}
async function saved(db: Db, key: string) { const [r] = await db.select().from(schema.handins).where(eq(schema.handins.key, key)).limit(1); return r?.result ? JSON.parse(r.result) : null; }
async function keep(db: Db, key: string, kind: string, input: unknown, result: unknown) { // a failure gets a row of its own, so it counts towards the day but is asked again next time
  const at = new Date(), row = { key: result ? key : `failed|${at.getTime()}|${Math.random()}|${key}`, kind, input: JSON.stringify(input), result: result ? JSON.stringify(result) : null, version: HANDIN_VERSION, at };
  await db.insert(schema.handins).values(row).onConflictDoUpdate({ target: schema.handins.key, set: { result: row.result, at } });
}

// Seconds before a late reply is asked for a second time: later than 9 in 10 replies took, so few calls are doubled. Measured in Muse, see docs/design.md
const LATE = { second_opinion: 5.5, ask: 20, hand_in: 20, hand_in_argue: 18, hand_in_brief: 20 };

async function timed<T>(db: Db, kind: string, call: Promise<T | null>): Promise<T | null> { // notes how a call went. The note can fail without losing the answer
  const at = new Date(), result = await call;
  await note(db, kind, result !== null, at);
  return result;
}
async function note(db: Db, kind: string, ok: boolean, at: Date) { try { await db.insert(schema.calls).values({ kind, ok, ms: Date.now() - at.getTime(), at }); } catch { /* only a note */ } }
// The same for a reply he waits for, with a second call when the first is late. That one is noted as "<kind>_again", ok when its reply was used
async function live<T>(db: Db, kind: keyof typeof LATE, model: Model, call: (model: Model) => Promise<T | null>): Promise<T | null> {
  const at = new Date(); let again: boolean | null = null;
  const result = await timed(db, kind, call(steady(model, LATE[kind], (won) => { again = won; })));
  if (again !== null) await note(db, `${kind}_again`, again, at);
  return result;
}

const DESK_KEYS = ["course.progress", "course.log", "course.writing", "course.marks", "course.extra", "course.teacher"];

async function values(db: Db, keys: string[]): Promise<Record<string, unknown>> { const rows = await db.select().from(schema.kv).where(inArray(schema.kv.key, keys)); return Object.fromEntries(rows.map((r: { key: string; value: string }) => [r.key, JSON.parse(r.value)])); }
const OPEN_KEYS = ["course.progress", "course.writing", "course.handin", "course.marks", "course.extra", "course.trips", "course.reports", "course.voice"]; // open_course
async function acceptedAnswers(db: Db): Promise<{ question: string; answer: string }[]> {
  const rows: { question: string; answer: string; mark: string | null }[] = await db.select().from(schema.marks).where(and(isNotNull(schema.marks.mark), eq(schema.marks.version, VERSION)));
  return rows.filter((r) => Mark.parse(JSON.parse(r.mark!)).verdict === "right").map((r) => ({ question: r.question, answer: r.answer }));
}
const VOICE = "course.voice"; // the recorded lines: id and size
const fromBase64 = (data: string) => { const t = atob(data), b = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) b[i] = t.charCodeAt(i); return b; };
// A pack: "KRV1", the length of its list in 4 bytes, the list as JSON [[id, size], ...], then the MP3 files one after another
function unpack(b: Uint8Array): { id: string; bytes: Uint8Array }[] {
  const wrong = (why: string) => new Error("voice_add: " + why);
  if (new TextDecoder().decode(b.subarray(0, 4)) !== "KRV1" || b.length < 8) throw wrong("not a pack file");
  const n = new DataView(b.buffer, b.byteOffset).getUint32(4, true), list = z.array(z.tuple([z.string().regex(/^gp-[0-9a-z]{4,14}$/), z.number().int().min(100).max(300_000)])).min(1).max(600).parse(JSON.parse(new TextDecoder().decode(b.subarray(8, 8 + n))));
  let at = 8 + n;
  const out = list.map(([id, size]) => { const bytes = b.slice(at, at + size); at += size; if (!((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0))) throw wrong(id + " is not an MP3 file"); return { id, bytes }; });
  if (at !== b.length) throw wrong("the pack is cut off or too long");
  return out;
}
const REPORT_AT = "course.report."; // each report has its own key, and course.reports lists them

export const Actions = {
  kv_get: defineAction({
    description: "Reads one saved value by key, such as course.progress. The value is null when nothing is saved.",
    request: z.object({ key: z.string().min(1).max(200) }),
    response: z.object({ key: z.string(), value: z.any() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.kv).where(eq(schema.kv.key, args.key)).limit(1);
      return { key: args.key, value: rows[0] ? JSON.parse(rows[0].value) : null };
    },
  }),

  open_course: defineAction({
    description: "What the app opens with, in one request: progress, writing, hand-ins, marks, extra questions, field trips, the list of report cards, and the answers the model has called right. A key with nothing saved is null. Reads only.",
    request: z.object({}),
    response: z.object({ values: z.record(z.string(), z.any()), answers: z.array(z.object({ question: z.string(), answer: z.string() })) }),
    async handler(ctx) {
      const db = dbOf(ctx), [had, answers] = await Promise.all([values(db, OPEN_KEYS), acceptedAnswers(db)]);
      return { values: Object.fromEntries(OPEN_KEYS.map((k) => [k, had[k] ?? null])), answers };
    },
  }),

  kv_set: defineAction({
    description: "Saves one JSON value by key, replacing any earlier value. Routines may write only course.trips with it. For marks and extra questions, use desk_save.",
    request: z.object({ key: z.string().min(1).max(200), value: z.any() }),
    response: z.object({ key: z.string(), value: z.any() }),
    async handler(ctx, args) {
      const value = JSON.stringify(args.value);
      if (value === undefined) throw new Error("kv_set: value is missing");
      const db = ctx.db<typeof schema>(), updatedAt = new Date();
      await db.insert(schema.kv).values({ key: args.key, value, updatedAt })
        .onConflictDoUpdate({ target: schema.kv.key, set: { value, updatedAt } });
      return { key: args.key, value: args.value };
    },
  }),

  save: defineAction({
    description: "The app saves the learner's progress with this. It merges only what changed and keeps a daily copy for the last three study days. For the app only: routines must never call it.",
    request: z.object({ progress: z.looseObject({}).optional(), log: z.array(z.looseObject({})).max(400).optional(), writing: z.record(z.string(), z.any()).optional(), handin: z.record(z.string(), z.any()).optional() }),
    response: z.object({ saved: z.array(z.string()) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>(), updatedAt = new Date();
      const rows = await db.select().from(schema.kv).where(inArray(schema.kv.key, SAVE_KEYS));
      const write = mergeSave(Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)])), args, updatedAt.getTime()), keys = Object.keys(write);
      if (keys.length) await db.insert(schema.kv).values(keys.map((key) => ({ key, value: JSON.stringify(write[key]), updatedAt })))
        .onConflictDoUpdate({ target: schema.kv.key, set: { value: sql`excluded.value`, updatedAt: sql`excluded.updated_at` } });
      return { saved: keys };
    },
  }),

  second_opinion: defineAction({
    description: "Asks the model whether a typed sentence the answer key rejected is right after all. Saved marks are reused. mark is null when there is no usable answer. For the app only: routines must never call it.",
    request: z.object({ task: z.string().min(1).max(400), example: z.string().min(1).max(200), answer: z.string().min(1).max(80).regex(/^.*[가-힣].*$/) }),
    response: z.object({ mark: Mark.nullable(), ms: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>(), key = keyOf(args), at = new Date();
      const [saved] = await db.select().from(schema.marks).where(eq(schema.marks.key, key)).limit(1);
      if (saved?.mark) return { mark: Mark.parse(JSON.parse(saved.mark)), ms: Date.now() - at.getTime() };
      const [today] = await db.select({ n: count() }).from(schema.marks).where(gte(schema.marks.at, new Date(at.getTime() - 864e5)));
      if ((today?.n ?? 0) >= DAILY) return { mark: null, ms: Date.now() - at.getTime() };
      const m = await live(dbOf(ctx), "second_opinion", ctx.inference, (model) => secondOpinion(model, args)), mark = m && JSON.stringify(m);
      await db.insert(schema.marks).values({ key, question: `${args.task}|${args.example}`, answer: args.answer, mark, version: VERSION, at }).onConflictDoUpdate({ target: schema.marks.key, set: { mark, at } });
      return { mark: m, ms: Date.now() - at.getTime() };
    },
  }),

  accepted: defineAction({
    description: "Answers the model has already called right, by question, so the app accepts them at once. Reads only.",
    request: z.object({}),
    response: z.object({ answers: z.array(z.object({ question: z.string(), answer: z.string() })) }),
    async handler(ctx) {
      return { answers: await acceptedAnswers(dbOf(ctx)) };
    },
  }),

  ask: defineAction({
    description: "The live teacher in the app. Answers one message and keeps the conversation. Without talk it starts one, or returns the earlier one that began the same way. try_out answers without saving anything. For the app only: routines must never call it.",
    request: z.object({ talk: z.number().int().optional(), text: z.string().trim().min(1).max(300), level: z.string().max(1500).default(""), about: About.optional(), try_out: z.boolean().optional() }),
    response: z.object({ talk: z.number().nullable(), messages: z.array(Message), problem: z.enum(["failed", "limit"]).nullable(), ms: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>(), at = new Date(), opening = [TALK_VERSION, JSON.stringify(args.about ?? null), args.text.normalize("NFC").toLowerCase().replace(/\s+/g, " ")].join("|");
      const [old] = args.try_out ? [] : await db.select().from(schema.talks).where(args.talk === undefined ? eq(schema.talks.opening, opening) : eq(schema.talks.id, args.talk)).orderBy(desc(schema.talks.id)).limit(1);
      const before = old ? z.array(Message).parse(JSON.parse(old.messages)) : [];
      if (old && args.talk === undefined) return { talk: old.id, messages: before, problem: null, ms: Date.now() - at.getTime() };
      const [today] = await db.select({ n: count() }).from(schema.talkCalls).where(gte(schema.talkCalls.at, new Date(at.getTime() - 864e5)));
      if ((today?.n ?? 0) >= TALK_DAILY) return { talk: old?.id ?? null, messages: before, problem: "limit" as const, ms: Date.now() - at.getTime() };
      await db.insert(schema.talkCalls).values({ at });
      const about = old ? (old.about ? About.parse(JSON.parse(old.about)) : null) : (args.about ?? null), answer = await live(dbOf(ctx), "ask", ctx.inference, (model) => reply(model, before, args.text, args.level, about));
      if (!answer) return { talk: old?.id ?? null, messages: before, problem: "failed" as const, ms: Date.now() - at.getTime() };
      const messages: Message[] = [...before, { by: "me", text: args.text }, answer];
      if (args.try_out) return { talk: null, messages, problem: null, ms: Date.now() - at.getTime() };
      if (old) { await db.update(schema.talks).set({ messages: JSON.stringify(messages), at }).where(eq(schema.talks.id, old.id)); return { talk: old.id, messages, problem: null, ms: Date.now() - at.getTime() }; }
      const [made] = await db.insert(schema.talks).values({ opening, title: about ? about.question : args.text, about: about && JSON.stringify(about), messages: JSON.stringify(messages), at }).returning({ id: schema.talks.id });
      return { talk: made?.id ?? null, messages, problem: null, ms: Date.now() - at.getTime() };
    },
  }),

  hand_in: defineAction({
    description: "Hand it in: marks a short piece of writing out of 3 on message, endings and particles, and suggests the next brief. The same text to the same brief returns the saved mark at no cost. mark is null when no usable mark came back. For the app only: routines must never call it.",
    request: z.object({ brief: Brief, text: z.string().trim().min(1).max(1200).regex(/[가-힣]/), taught: z.string().max(4000).default("") }),
    response: z.object({ key: z.string(), mark: HandinMark.nullable(), problem: Problem, ms: z.number() }),
    async handler(ctx, args) {
      const db = dbOf(ctx), at = Date.now(), key = markKey(args.brief, args.text), ms = () => Date.now() - at, old = await saved(db, key);
      if (old) return { key, mark: HandinMark.parse(old), problem: null, ms: ms() };
      if ((await handinCalls(db, false)) >= HANDIN_DAILY) return { key, mark: null, problem: "limit" as const, ms: ms() };
      const mark = await live(db, "hand_in", ctx.inference, (model) => markIt(model, args.brief, args.text, args.taught));
      await keep(db, key, "mark", { brief: args.brief, text: args.text }, mark);
      return { key, mark, problem: mark ? null : ("failed" as const), ms: ms() };
    },
  }),

  hand_in_argue: defineAction({
    description: "Hand it in: the learner argues one mark. Gives points back only for a sound argument, never lowers a mark, and answers each criterion once. For the app only: routines must never call it.",
    request: z.object({ key: z.string().min(1).max(2000), criterion: Criterion, argument: z.string().trim().min(1).max(600), taught: z.string().max(4000).default("") }),
    response: z.object({ argument: Argument.nullable(), problem: Problem, ms: z.number() }),
    async handler(ctx, args) {
      const db = dbOf(ctx), at = Date.now(), ms = () => Date.now() - at, [row] = await db.select().from(schema.handins).where(and(eq(schema.handins.key, args.key), eq(schema.handins.kind, "mark"))).limit(1);
      if (!row?.result) return { argument: null, problem: "unknown" as const, ms: ms() };
      const mark = HandinMark.parse(JSON.parse(row.result)), input = JSON.parse(row.input) as { brief: Brief; text: string }, key = argueKey(args.key, args.criterion), old = await saved(db, key);
      if (old) return { argument: Argument.parse(old), problem: "used" as const, ms: ms() };
      if (mark[args.criterion].score >= 3) return { argument: null, problem: "used" as const, ms: ms() };
      if ((await handinCalls(db, false)) >= HANDIN_DAILY) return { argument: null, problem: "limit" as const, ms: ms() };
      const argument = await live(db, "hand_in_argue", ctx.inference, (model) => argueIt(model, input.brief, input.text, mark, args.criterion, args.argument, args.taught));
      await keep(db, key, "argue", { mark: args.key, criterion: args.criterion, argument: args.argument }, argument);
      return { argument, problem: argument ? null : ("failed" as const), ms: ms() };
    },
  }),

  hand_in_brief: defineAction({
    description: "Hand it in: writes a brief for the learner's unit that practises one criterion, at an easy, medium or hard level, within what the course has taught. Saved, so the same request returns the same brief. For the app only: routines must never call it.",
    request: z.object({ unit: z.string().min(1).max(20), focus: Criterion, n: z.number().int().min(0).max(100000), level: Level.default("medium"), taught: z.string().max(4000).default(""), before: z.array(z.string().max(400)).max(5).default([]) }),
    response: z.object({ brief: Brief.nullable(), problem: Problem, ms: z.number() }),
    async handler(ctx, args) {
      const db = dbOf(ctx), at = Date.now(), ms = () => Date.now() - at, key = briefKey(args.unit, args.focus, args.n, args.level), old = await saved(db, key);
      if (old) return { brief: Brief.parse(old), problem: null, ms: ms() };
      if ((await handinCalls(db, false)) >= HANDIN_DAILY) return { brief: null, problem: "limit" as const, ms: ms() };
      const brief = await live(db, "hand_in_brief", ctx.inference, (model) => briefIt(model, args.focus, args.taught, args.before, args.level));
      await keep(db, key, "brief", { unit: args.unit, focus: args.focus, level: args.level }, brief);
      return { brief, problem: brief ? null : ("failed" as const), ms: ms() };
    },
  }),

  hand_in_trial: defineAction({
    description: `For testing Hand it in: marks cases from its built-in test set (${TRIAL.length} cases, ids 0 to ${TRIAL.length - 1}) with the real model, side by side, and returns each mark with its time. Saves no marks and leaves the learner's daily limit alone. Run it in batches, from and to like a slice. A batch runs side by side, so time single calls with to = from + 1. short: true tries instructions with shorter notes, which the app does not use.`,
    request: z.object({ from: z.number().int().min(0), to: z.number().int().min(1), short: z.boolean().default(false) }),
    response: z.object({ results: z.array(z.object({ id: z.string(), mark: HandinMark.nullable(), ms: z.number() })), problem: Problem, ms: z.number() }),
    async handler(ctx, args) {
      const db = dbOf(ctx), at = Date.now(), cases = TRIAL.slice(args.from, Math.min(args.to, args.from + 10));
      if ((await handinCalls(db, true)) + cases.length > TRIAL_DAILY) return { results: [], problem: "limit" as const, ms: Date.now() - at };
      const results = await Promise.all(cases.map(async (c) => {
        const t = Date.now(), mark = await markIt(ctx.inference, c.brief, c.text, c.taught, args.short), ms = Date.now() - t;
        await db.insert(schema.handins).values({ key: `trial|${t}|${Math.random()}|${c.id}`, kind: "trial", input: c.id, result: null, version: HANDIN_VERSION, at: new Date(t) });
        return { id: c.id, mark, ms };
      }));
      return { results, problem: null, ms: Date.now() - at };
    },
  }),

  talks: defineAction({
    description: "The latest conversations with the live teacher, newest first. Reads only.",
    request: z.object({}),
    response: z.object({ talks: z.array(z.object({ talk: z.number(), title: z.string(), messages: z.array(Message) })) }),
    async handler(ctx) {
      const rows = await ctx.db<typeof schema>().select().from(schema.talks).orderBy(desc(schema.talks.at)).limit(8);
      return { talks: rows.map((r) => ({ talk: r.id, title: r.title, messages: z.array(Message).parse(JSON.parse(r.messages)) })) };
    },
  }),

  status: defineAction({
    description: "One small look at how study is going: the installed version, the last study day, lessons and scenes done, the next scene's title, the latest automatic copy. Reads only.",
    request: z.object({}),
    response: z.looseObject({ version: z.string(), started: z.boolean() }),
    async handler(ctx) {
      const rows = await ctx.db<typeof schema>().select().from(schema.kv).where(inArray(schema.kv.key, SAVE_KEYS));
      return { version: APP_VERSION, started: false, ...courseStatus(Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)])), Date.now()) };
    },
  }),

  ai_calls: defineAction({
    description: "How the model calls went in the last 30 days, by kind: how many, how many gave nothing usable, and the middle and slowest time in ms. A kind ending in _again counts the late or broken calls that were asked a second time: failed there means the first reply was used after all, or neither. Holds none of the text. Reads only.",
    request: z.object({}),
    response: z.object({ calls: z.array(z.object({ kind: z.string(), n: z.number(), failed: z.number(), median_ms: z.number(), slowest_ms: z.number() })) }),
    async handler(ctx) {
      const rows = await ctx.db<typeof schema>().select().from(schema.calls).where(gte(schema.calls.at, new Date(Date.now() - 30 * 864e5))), kinds = [...new Set(rows.map((r) => r.kind))].sort();
      return { calls: kinds.map((kind) => { const l = rows.filter((r) => r.kind === kind), ms = l.map((r) => r.ms).sort((a, b) => a - b); return { kind, n: l.length, failed: l.filter((r) => !r.ok).length, median_ms: ms[Math.floor((ms.length - 1) / 2)]!, slowest_ms: ms.at(-1)! }; }) };
    },
  }),

  voice_add: defineAction({
    description: "Stores recorded lines of the listening stage and lists them for the app. data is one pack file from scripts/record_voice.mjs, in base64. All of the pack is stored, or none is listed. The same line again replaces its recording. For release tasks only.",
    request: z.object({ data: z.base64().min(100).max(6_000_000) }),
    response: z.object({ added: z.number(), added_bytes: z.number(), lines: z.number(), total_bytes: z.number() }),
    async handler(ctx, args) {
      const clips = unpack(fromBase64(args.data)), updatedAt = new Date(), db = dbOf(ctx);
      for (const c of clips) await ctx.blobs.put(`audio-${c.id}.mp3`, c.bytes, { contentType: "audio/mpeg" }); // stored before they are listed, so the app never asks for a file that isn't there
      const value = JSON.stringify(Object.fromEntries(clips.map((c) => [c.id, c.bytes.length]))), sum = (o: number[]) => o.reduce((a, b) => a + b, 0);
      await db.insert(schema.kv).values({ key: VOICE, value, updatedAt }).onConflictDoUpdate({ target: schema.kv.key, set: { value: sql`json_patch(CASE WHEN json_valid(${schema.kv.value}) THEN ${schema.kv.value} ELSE '{}' END, excluded.value)`, updatedAt } }); // the database adds them to the list in one step, so two runs that store at once keep each other's lines
      const all = (await values(db, [VOICE]))[VOICE] as Record<string, number>;
      return { added: clips.length, added_bytes: sum(clips.map((c) => c.bytes.length)), lines: Object.keys(all).length, total_bytes: sum(Object.values(all)) };
    },
  }),

  kv_export: defineAction({
    description: "Returns every saved key and value, as a backup of all course data. Restore it with one kv_set per key.",
    request: z.object({}),
    response: z.object({ rows: z.array(z.object({ key: z.string(), value: z.any(), updated_at: z.string() })) }),
    async handler(ctx) {
      const rows = await ctx.db<typeof schema>().select().from(schema.kv);
      return { rows: rows.map((r) => ({ key: r.key, value: JSON.parse(r.value), updated_at: r.updatedAt.toISOString() })) };
    },
  }),

  report_cards: defineAction({
    description: "The report cards: the list of all of them, the newest one in full, the figures as they stand now, and whether there is anything new to report on (need is 0 then, otherwise 1). id returns that one in full instead. Reads only.",
    request: z.object({ id: z.string().regex(/^r\d+$/).optional() }),
    response: z.object({ cards: z.array(z.any()), report: z.any(), now: z.any(), follow: z.array(z.any()), need: z.number(), answers: z.number() }),
    async handler(ctx, args) {
      const db = await values(dbOf(ctx), report.KEYS), cards = report.cards(db), id = args.id ?? cards.at(-1)?.id, f = report.fresh(db), one = id ? await values(dbOf(ctx), [REPORT_AT + id]) : {};
      return { cards, report: id ? (one[REPORT_AT + id] ?? null) : null, now: report.facts(LESSONS, db, Date.now()), follow: report.followUp(db), need: f.need, answers: f.answers };
    },
  }),

  report_card: defineAction({
    description: "Writes a new report card with the model from what the learner has answered and written, checks it and saves it. The app calls it when they ask. A routine may call it once, and only when desk_open says report_due. Returns only its number and size, never its text. problem: early (nothing new since the last one), limit (enough for today) or failed (nothing usable came back, nothing was saved).",
    request: z.object({}),
    response: z.object({ id: z.string().nullable(), no: z.number().nullable(), points: z.number(), steps: z.number(), problem: z.enum(["early", "limit", "failed"]).nullable(), ms: z.number() }),
    async handler(ctx) {
      const db = dbOf(ctx), at = Date.now(), none = (problem: "early" | "limit" | "failed") => ({ id: null, no: null, points: 0, steps: 0, problem, ms: Date.now() - at }), had = await values(db, report.KEYS);
      if (report.fresh(had).need) return none("early");
      const [n] = await db.select({ n: count() }).from(schema.calls).where(and(eq(schema.calls.kind, "report_card"), gte(schema.calls.at, new Date(at - 864e5))));
      if ((n?.n ?? 0) >= REPORT_DAILY) return none("limit");
      const made = await timed(db, "report_card", writeReport(ctx.inference, had, at)); if (!made) return none("failed");
      const cards = report.cards(await values(db, ["course.reports"])); // read again: another one may have been written meanwhile
      if (cards.some((c: { at: string }) => c.at > (made.since || ""))) return { ...none("early") };
      const updatedAt = new Date(), rows = [[REPORT_AT + made.id, made], ["course.reports", [...cards, report.brief(made)]]].map(([key, value]) => ({ key: key as string, value: JSON.stringify(value), updatedAt }));
      await db.insert(schema.kv).values(rows).onConflictDoUpdate({ target: schema.kv.key, set: { value: sql`excluded.value`, updatedAt: sql`excluded.updated_at` } });
      return { id: made.id, no: made.no, points: made.focus.length, steps: made.next.length, problem: null, ms: Date.now() - at };
    },
  }),

  desk_open: defineAction({
    description: "The teacher's desk, step 1. Returns the writing that still needs marking, the lessons the learner keeps missing, the teacher's notebook, and whether a report card is due. Reads only. If nothing_to_do is true and report_due is false, stop.",
    request: z.object({}),
    response: z.looseObject({ nothing_to_do: z.boolean(), report_due: z.boolean() }),
    async handler(ctx) {
      const db = await values(dbOf(ctx), [...DESK_KEYS, ...report.KEYS]), now = Date.now();
      return { ...openDesk(db, now), report_due: report.due(db, now) };
    },
  }),

  desk_save: defineAction({
    description: "The teacher's desk, step 2. Checks the marks, questions and notebook, then saves them together. If anything fails a check, nothing is saved and problems says what to fix. Can write only course.marks, course.extra and course.teacher.",
    request: z.object({
      marks: z.array(z.object({ unit: z.string(), written_at: z.string(), corrected: z.string(), notes: z.array(z.string()) })).max(38).optional(),
      extra: z.array(z.looseObject({ lesson: z.string(), k: z.string() })).max(20).optional(),
      notebook: z.record(z.string(), z.any()).optional(),
      check_only: z.boolean().optional(),
    }),
    response: z.object({ saved: z.boolean(), problems: z.array(z.string()), marked: z.array(z.string()), questions: z.number(), wrote: z.array(z.string()) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>(), updatedAt = new Date();
      const rows = await db.select().from(schema.kv).where(inArray(schema.kv.key, DESK_KEYS));
      const { problems, write, marked = [], questions = 0 } = saveDesk(Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)])), args, updatedAt.getTime());
      const wrote = Object.keys(write), saved = !problems.length && !args.check_only && wrote.length > 0;
      if (saved) await db.insert(schema.kv).values(wrote.map((key) => ({ key, value: JSON.stringify(write[key]), updatedAt })))
        .onConflictDoUpdate({ target: schema.kv.key, set: { value: sql`excluded.value`, updatedAt: sql`excluded.updated_at` } });
      return { saved, problems, marked, questions, wrote: saved ? wrote : [] };
    },
  }),
} satisfies ActionsModule;
