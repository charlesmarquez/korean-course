import { defineAction, z, type ActionsModule } from "@hatch/space-sdk";
import { and, count, desc, eq, gte, inArray, isNotNull, ne, sql } from "drizzle-orm";
import * as schema from "./schema";
import { openDesk, saveDesk } from "./desk";
import { DAILY, keyOf, Mark, secondOpinion, VERSION } from "./marker";
import { Meaning, MEANING_DAILY, MEANING_VERSION, meaningKey, sameMeaning } from "./meaning";
import { About, Message, reply, TALK_DAILY, TALK_VERSION } from "./teacher";
import { courseStatus, mergeSave, SAVE_KEYS, APP_VERSION, packClips } from "./save";
import { argueIt, argueKey, Argument, Brief, briefIt, briefKey, Criterion, HANDIN_DAILY, HANDIN_VERSION, Level, markIt, markKey, Mark as HandinMark } from "./handin";
import { TRIAL } from "./trial";
import { LESSONS, report } from "./facts";
import { findWords } from "./dictionary";
import { glance } from "./glance";
import { Line, READ_DAILY, readLines } from "./reader";
import { lookOnline } from "./search";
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
const LATE = { second_opinion: 5.5, meaning: 5.5, ask: 20, hand_in: 20, hand_in_argue: 18, hand_in_brief: 20 };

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
// What Muse can bring while the app is open. An open page hears of it (tellPages) and reads it with news
const NEWS_KEYS = ["course.marks", "course.extra", "course.trips", "course.reports"], GLANCE_KEYS = ["course.progress", "course.writing", "course.handin", "course.marks", "course.reports"];
const tellPages = (ctx: { invalidateQueries: () => void }) => { try { ctx.invalidateQueries(); } catch { /* what was saved stays saved, and a page looks by itself when it is opened again */ } };
const CLIP = /^gp-[0-9a-z]{4,14}$/, WANTED = "course.voicewanted", VOICE_BATCH = 40, VOICE_TRIES = 2; // lines in one recording run, and how often a line is tried in a week: the speech tool refuses a few words every time
type Wanted = { text: string; at: number; task?: string | null; start?: string; failed?: boolean | null; done?: number | null; tries?: number };
// Adds to a list in one step of the database, so two runs that write at once keep each other's lines
const patch = (db: Db, key: string, add: Record<string, unknown>) => { const updatedAt = new Date(); return db.insert(schema.kv).values({ key, value: JSON.stringify(add), updatedAt }).onConflictDoUpdate({ target: schema.kv.key, set: { value: sql`json_patch(CASE WHEN json_valid(${schema.kv.value}) THEN ${schema.kv.value} ELSE '{}' END, excluded.value)`, updatedAt } }); };
// Muse's own word on a run: over, although some of its lines never came. Anything else, such as not_found, says nothing, because Muse forgets a task after a while. The reply's type isn't known here, so it is read with care
const LOOK_AFTER = 30e3, LOOK_FOR = 2e3; // one line takes about 25 seconds. A slow answer isn't waited for
async function isOver(agent: { status: (id: string) => Promise<unknown> }, task: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { const s = (await Promise.race([agent.status(task), new Promise((r) => { timer = setTimeout(r, LOOK_FOR, null); })])) as { status?: unknown } | null; return s?.status === "failed" || s?.status === "completed"; } catch { return false; } finally { clearTimeout(timer); }
}
// The same lines on the same try have the same key, so two pages that ask at once start one run. Another try, or another day, has another key
async function runKey(lines: { id: string; tries: number }[], now: number): Promise<string> {
  const text = [Math.floor(now / 864e5), ...lines.map((l) => `${l.id}.${l.tries}`).sort()].join(), hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return "voice-" + [...hash.slice(0, 10)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// The lines are recorded four at a time, and any that failed once more by itself. The pack is the one unpack() reads
// The speech tool refuses some short lines, such as 주말, as "a language it doesn't support", but takes them in one of these spellings, which sound the same. The same list as in scripts/record_voice.mjs
const spellings = (t: string) => { const end = t.match(/[.?!…]*$/)![0], bare = t.slice(0, t.length - end.length); return [...new Set([`"${bare}${end || "."}"`, t.replace(/ /g, ""), `${bare}...${end}`, `${bare}~${end}`, `${bare}.`])].filter((x) => x !== t); };
// slug: the Space whose page asked. The course may run under another one than korean-course, and next to a second copy
const recordNew = (lines: { id: string; text: string }[], at: number, slug?: string) => `Record ${lines.length} short Korean ${lines.length > 1 ? "lines" : "line"} for ${/^[a-z0-9-]+$/.test(slug ?? "") ? `the Space with slug ${slug}` : "the Korean course Space that started this task"}, and store them there, in no other Space. The learner is waiting for them on the screen, so do only this, at once, and send no message to the user.
1. Run this in your shell, as it is:
mkdir -p ~/workspace/korean-course-voice/${at} && cd ~/workspace/korean-course-voice/${at}
rec() { [ -s "$1.mp3" ] || /opt/hatch/bin/tts speak --text "$2" --voice avocado_v2:MAI_01_ko_kr --language ko --format mp3 --speed 100 --output "$PWD/$1.mp3"; }
${lines.map((l, i) => `rec ${l.id} '${l.text}' &${i % 4 === 3 || i === lines.length - 1 ? "\nwait" : ""}`).join("\n")}
${lines.map((l) => `for s in ${[l.text, ...spellings(l.text)].map((s) => `'${s}'`).join(" ")}; do rec ${l.id} "$s"; done`).join("\n")}
node -e 'const f=require("fs"),a=process.argv.slice(1).map(i=>[i,f.existsSync(i+".mp3")?f.readFileSync(i+".mp3"):Buffer.alloc(0)]),l=Buffer.from(JSON.stringify(a.map(([i,b])=>[i,b.length]))),n=Buffer.alloc(4);n.writeUInt32LE(l.length);f.writeFileSync("pack.bin",Buffer.concat([Buffer.from("KRV1"),n,l,...a.map(x=>x[1])]))' ${lines.map((l) => l.id).join(" ")}
echo "$PWD/pack.bin"
2. Call that Space's action voice_add with {"data": {"$file": "<the path it printed>"}}. Do this even if the speech tool refused every line: the pack then says so, and the app stops waiting. Leave the files as the tool made them: their hidden AI mark has to stay.
If a step fails, try it once more, then stop.`;
const mp3 = (b: Uint8Array, id: string) => { if (b.length < 100 || b.length > 600_000 || !((b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0))) throw new Error(`voice_add: ${id} is not an MP3 file of 100 to 600,000 bytes`); return b; };
const fromBase64 = (data: string) => { const t = atob(data), b = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) b[i] = t.charCodeAt(i); return b; };
// A pack: "KRV1", the length of its list in 4 bytes, the list as JSON [[id, size], ...], then the MP3 files one after another. Size 0: the speech tool refused this line
function unpack(b: Uint8Array): { clips: { id: string; bytes: Uint8Array }[]; refused: string[] } {
  const wrong = (why: string) => new Error("voice_add: " + why);
  if (new TextDecoder().decode(b.subarray(0, 4)) !== "KRV1" || b.length < 8) throw wrong("not a pack file");
  const n = new DataView(b.buffer, b.byteOffset).getUint32(4, true), list = z.array(z.tuple([z.string().regex(CLIP), z.number().int().min(0).max(600_000)])).min(1).max(600).parse(JSON.parse(new TextDecoder().decode(b.subarray(8, 8 + n))));
  let at = 8 + n;
  const clips = list.filter(([, size]) => size).map(([id, size]) => { const bytes = b.slice(at, at + size); at += size; return { id, bytes: mp3(bytes, id) }; });
  if (at !== b.length) throw wrong("the pack is cut off or too long");
  return { clips, refused: list.filter(([, size]) => !size).map(([id]) => id) };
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
    description: "What the app opens with, in one request: progress, writing, hand-ins, marks, extra questions, field trips, the list of report cards, and the answers the model has called right. A key with nothing saved is null. voice_at names the state of the list of recordings: a page that sends the one it has kept gets null for an unchanged list. Reads only.",
    request: z.object({ voice_at: z.string().max(60).optional() }),
    response: z.object({ voice_at: z.string().nullable(), values: z.record(z.string(), z.any()), answers: z.array(z.object({ question: z.string(), answer: z.string() })) }),
    async handler(ctx, args) {
      const db = dbOf(ctx), [had, answers, [voice]] = await Promise.all([values(db, OPEN_KEYS.filter((k) => k !== VOICE)), acceptedAnswers(db), db.select().from(schema.kv).where(eq(schema.kv.key, VOICE)).limit(1)]);
      const voice_at = voice ? `${voice.updatedAt.getTime()}-${voice.value.length}` : null; // every change of the list has a new time, and a new line makes it longer
      if (voice && voice_at !== args.voice_at) had[VOICE] = packClips(JSON.parse(voice.value)); // only the names, packed: with 13,000 recordings that is 120 KB, the largest part of the opening
      return { voice_at, values: Object.fromEntries(OPEN_KEYS.map((k) => [k, had[k] ?? null])), answers };
    },
  }),

  news: defineAction({
    description: "What Muse may have brought since the app was opened: marks, extra questions, field trips and the list of report cards. A key with nothing saved is null. Reads only.",
    request: z.object({}),
    response: z.object({ values: z.record(z.string(), z.any()) }),
    async handler(ctx) {
      const had = await values(dbOf(ctx), NEWS_KEYS);
      return { values: Object.fromEntries(NEWS_KEYS.map((k) => [k, had[k] ?? null])) };
    },
  }),

  glance: defineAction({
    description: "What the home-screen widget shows, worked out from the saved data as the app does it: where the course goes on, how many words are due, a word that keeps being missed, the one thing that is waiting, how many kept show lines are due today, which of the last 14 days had any study (today last), and how long ago the last lesson was finished. zone: the learner's time zone, such as Asia/Seoul, because the server's days are UTC. No model call. Reads only.",
    request: z.object({ zone: z.string().max(60).optional() }),
    response: z.object({
      go: z.object({ state: z.enum(["start", "half", "next", "done"]), topic: z.string() }), review: z.number(), missed: z.object({ ko: z.string(), en: z.string() }).nullable(),
      waiting: z.object({ kind: z.enum(["writing", "report", "test", "line", "scene", "none"]), text: z.string(), ko: z.string().optional(), en: z.string().optional() }), lines: z.number(),
      days: z.array(z.boolean()), last: z.object({ days: z.number(), hours: z.number() }).nullable(),
    }),
    async handler(ctx, { zone }) { return glance(await values(dbOf(ctx), GLANCE_KEYS), Date.now(), zone); },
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
      if (NEWS_KEYS.includes(args.key)) tellPages(ctx);
      return { key: args.key, value: args.value };
    },
  }),

  save: defineAction({
    description: "The app saves the learner's progress with this. It merges only what changed and keeps a daily copy for the last three study days. For the app only: routines must never call it.",
    request: z.object({ progress: z.looseObject({}).optional(), log: z.array(z.looseObject({})).max(400).optional(), writing: z.record(z.string(), z.any()).optional(), handin: z.record(z.string(), z.any()).optional() }),
    response: z.object({ saved: z.array(z.string()), version: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>(), updatedAt = new Date();
      const rows = await db.select().from(schema.kv).where(inArray(schema.kv.key, SAVE_KEYS));
      const write = mergeSave(Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)])), args, updatedAt.getTime()), keys = Object.keys(write);
      if (keys.length) await db.insert(schema.kv).values(keys.map((key) => ({ key, value: JSON.stringify(write[key]), updatedAt })))
        .onConflictDoUpdate({ target: schema.kv.key, set: { value: sql`excluded.value`, updatedAt: sql`excluded.updated_at` } });
      return { saved: keys, version: APP_VERSION }; // the page may be older: it stays open while the Space is updated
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
      const [today] = await db.select({ n: count() }).from(schema.marks).where(and(gte(schema.marks.at, new Date(at.getTime() - 864e5)), eq(schema.marks.version, VERSION)));
      if ((today?.n ?? 0) >= DAILY) return { mark: null, ms: Date.now() - at.getTime() };
      const m = await live(dbOf(ctx), "second_opinion", ctx.inference, (model) => secondOpinion(model, args)), mark = m && JSON.stringify(m);
      await db.insert(schema.marks).values({ key, question: `${args.task}|${args.example}`, answer: args.answer, mark, version: VERSION, at }).onConflictDoUpdate({ target: schema.marks.key, set: { mark, at } });
      return { mark: m, ms: Date.now() - at.getTime() };
    },
  }),

  meaning: defineAction({
    description: "Asks the model whether an answer in the learner's own English means about the same as the key, for listening, reading and what a line means. Saved marks are reused. mark is null when there is no usable answer. For the app only: routines must never call it.",
    request: z.object({ question: z.string().min(1).max(400), key: z.string().min(1).max(400), source: z.string().max(4000).default(""), answer: z.string().trim().min(1).max(200) }),
    response: z.object({ mark: Meaning.nullable(), ms: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>(), key = meaningKey(args), at = new Date();
      const [saved] = await db.select().from(schema.marks).where(eq(schema.marks.key, key)).limit(1);
      if (saved?.mark) return { mark: Meaning.parse(JSON.parse(saved.mark)), ms: Date.now() - at.getTime() };
      const [today] = await db.select({ n: count() }).from(schema.marks).where(and(gte(schema.marks.at, new Date(at.getTime() - 864e5)), eq(schema.marks.version, MEANING_VERSION)));
      if ((today?.n ?? 0) >= MEANING_DAILY) return { mark: null, ms: Date.now() - at.getTime() };
      const m = await live(dbOf(ctx), "meaning", ctx.inference, (model) => sameMeaning(model, args)), mark = m && JSON.stringify(m);
      await db.insert(schema.marks).values({ key, question: `${args.question}|${args.key}`, answer: args.answer, mark, version: MEANING_VERSION, at }).onConflictDoUpdate({ target: schema.marks.key, set: { mark, at } });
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
    description: "The live teacher in the app. Answers one message and keeps the conversation. Without talk it starts one, or returns the earlier one that began the same way. unknown: a word that neither the course nor the dictionary knows, which is searched on the web first. try_out answers without saving anything. For the app only: routines must never call it.",
    request: z.object({ talk: z.number().int().optional(), text: z.string().trim().min(1).max(300), level: z.string().max(1500).default(""), about: About.optional(), unknown: z.string().regex(/^[가-힣]{1,12}( [가-힣]{1,12}){0,2}$/).optional(), try_out: z.boolean().optional() }),
    response: z.object({ talk: z.number().nullable(), messages: z.array(Message), problem: z.enum(["failed", "limit"]).nullable(), ms: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>(), at = new Date(), opening = [TALK_VERSION, JSON.stringify(args.about ?? null), args.text.normalize("NFC").toLowerCase().replace(/\s+/g, " ")].join("|");
      const [old] = args.try_out ? [] : await db.select().from(schema.talks).where(args.talk === undefined ? eq(schema.talks.opening, opening) : eq(schema.talks.id, args.talk)).orderBy(desc(schema.talks.id)).limit(1);
      const before = old ? z.array(Message).parse(JSON.parse(old.messages)) : [];
      if (old && args.talk === undefined) return { talk: old.id, messages: before, problem: null, ms: Date.now() - at.getTime() };
      const [today] = await db.select({ n: count() }).from(schema.talkCalls).where(gte(schema.talkCalls.at, new Date(at.getTime() - 864e5)));
      if ((today?.n ?? 0) >= TALK_DAILY) return { talk: old?.id ?? null, messages: before, problem: "limit" as const, ms: Date.now() - at.getTime() };
      await db.insert(schema.talkCalls).values({ at });
      const about = old ? (old.about ? About.parse(JSON.parse(old.about)) : null) : (args.about ?? null), found = args.unknown ? await lookOnline((ctx as { tool?: unknown }).tool, args.unknown) : [], answer = await live(dbOf(ctx), "ask", ctx.inference, (model) => reply(model, before, args.text, args.level, about, found.length ? { word: args.unknown!, found } : undefined));
      if (!answer) return { talk: old?.id ?? null, messages: before, problem: "failed" as const, ms: Date.now() - at.getTime() };
      const messages: Message[] = [...before, { by: "me", text: args.text }, answer];
      if (args.try_out) return { talk: null, messages, problem: null, ms: Date.now() - at.getTime() };
      if (old) { await db.update(schema.talks).set({ messages: JSON.stringify(messages), at }).where(eq(schema.talks.id, old.id)); return { talk: old.id, messages, problem: null, ms: Date.now() - at.getTime() }; }
      const [made] = await db.insert(schema.talks).values({ opening, title: about ? about.question : args.text, about: about && JSON.stringify(about), messages: JSON.stringify(messages), at }).returning({ id: schema.talks.id });
      return { talk: made?.id ?? null, messages, problem: null, ms: Date.now() - at.getTime() };
    },
  }),

  dictionary: defineAction({
    description: "Look it up: the entries of the Korean Learners' Dictionary that each word of a line could come from, endings and all. Uses no model and saves nothing. Reads only.",
    request: z.object({ words: z.array(z.string().regex(/^[가-힣]{1,12}$/)).min(1).max(24) }),
    response: z.object({ found: z.record(z.string(), z.array(z.tuple([z.string(), z.string()]))) }),
    async handler(_ctx, args) { return { found: findWords(args.words) }; },
  }),

  read_lines: defineAction({
    description: "From a show: reads the Korean in a picture (a JPEG in base64) or a typed line, and says what each line means. Keeps neither. problem: failed or limit. For the app only: routines must never call it.",
    request: z.object({ image: z.base64().min(100).max(2_000_000).optional(), text: z.string().trim().min(1).max(200).regex(/[가-힣]/).optional() }).refine((a) => !!a.image !== !!a.text, "Either image or text"),
    response: z.object({ lines: z.array(Line), unclear: z.boolean(), problem: z.enum(["failed", "limit"]).nullable(), ms: z.number() }),
    async handler(ctx, args) {
      const db = dbOf(ctx), at = Date.now(), none = (problem: "failed" | "limit") => ({ lines: [], unclear: false, problem, ms: Date.now() - at });
      const [today] = await db.select({ n: count() }).from(schema.calls).where(and(eq(schema.calls.kind, "read_lines"), gte(schema.calls.at, new Date(at - 864e5))));
      if ((today?.n ?? 0) >= READ_DAILY) return none("limit");
      const got = await timed(db, "read_lines", readLines(ctx.inference as Parameters<typeof readLines>[0], args)); return got ? { ...got, problem: null, ms: Date.now() - at } : none("failed");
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

  voice_want: defineAction({
    description: "Asks for recordings of Korean lines the app has just shown: starts one Muse run that records them and stores them with voice_add. Returns at once. state is recorded, asked or failed. Called again with the same lines, it only says how far they are.",
    request: z.object({ lines: z.array(z.object({ id: z.string().regex(CLIP), text: z.string().trim().max(120).regex(/^[가-힣0-9 .,!?…]*[가-힣][가-힣0-9 .,!?…]*$/) })).min(1).max(VOICE_BATCH) }), // nothing but Korean, because it goes into a command
    response: z.object({ lines: z.array(z.object({ id: z.string(), state: z.enum(["recorded", "asked", "failed"]), bytes: z.number().nullable(), after_ms: z.number().nullable() })) }),
    async handler(ctx, args) {
      const db = dbOf(ctx), now = Date.now(), look = async () => { const had = await values(db, [VOICE, WANTED]); return { clips: (had[VOICE] ?? {}) as Record<string, number>, wanted: (had[WANTED] ?? {}) as Record<string, Wanted> }; }, lines = [...new Map(args.lines.map((l) => [l.id, l])).values()];
      let { clips, wanted } = await look();
      const busy = (w?: Wanted) => !!w && !w.failed && now - w.at < 15 * 60e3, stale = (w: Wanted) => now - w.at > 7 * 864e5, tries = (id: string) => { const w = wanted[id]; return !w || w.done || stale(w) ? 0 : w.tries ?? 1; }, late = lines.map((l) => wanted[l.id]).filter((w, i) => !clips[lines[i]!.id] && busy(w) && now - w!.at > LOOK_AFTER).map((w) => w!.task);
      const over = (await Promise.all([...new Set(late)].map(async (t) => (t && (await isOver(ctx.agent, t)) ? t : "")))).filter(Boolean);
      if (over.length) { // the run ended without these lines, so they needn't be waited for: they get their second try at once
        ({ clips, wanted } = await look()); const lost = Object.keys(wanted).filter((k) => over.includes(wanted[k]!.task ?? "") && !wanted[k]!.done && !clips[k]); // read again: they may have come while Muse was asked
        if (lost.length) { await patch(db, WANTED, Object.fromEntries(lost.map((k) => [k, { failed: true }]))); ({ clips, wanted } = await look()); }
      }
      const fresh = lines.filter((l) => !clips[l.id] && !busy(wanted[l.id]) && tries(l.id) < VOICE_TRIES); let failed = false;
      if (fresh.length) {
        const old = Object.keys(wanted).filter((k) => stale(wanted[k]!)), note = (more: object, spent = 1) => patch(db, WANTED, Object.fromEntries(fresh.map((l) => [l.id, { text: l.text, at: now, task: null, failed: null, done: null, tries: tries(l.id) + spent, ...more }])));
        await patch(db, WANTED, Object.fromEntries(old.map((k) => [k, null]))); await note({}); // written down first, so a second call can't start a second run
        try {
          const run = (await ctx.agent.spawnTask(recordNew(fresh, now, ctx.slug ?? ctx.viewer?.spaceSlug), { dedupeKey: await runKey(fresh.map((l) => ({ id: l.id, tries: tries(l.id) })), now) })) as { taskId?: unknown } | null;
          if (typeof run?.taskId === "string") await patch(db, WANTED, Object.fromEntries(fresh.map((l) => [l.id, { task: run.taskId }]))); // to ask Muse later how the run went
        } catch (e) { failed = true; await note({ failed: true, start: String(e).slice(0, 300) }, 0); }
      }
      const asked = new Set(failed ? [] : fresh.map((l) => l.id));
      return { lines: lines.map(({ id }) => ({ id, state: clips[id] ? "recorded" as const : busy(wanted[id]) || asked.has(id) ? "asked" as const : "failed" as const, bytes: clips[id] ?? null, after_ms: wanted[id]?.done ? wanted[id]!.done! - wanted[id]!.at : null })) };
    },
  }),

  voice_add: defineAction({
    description: "Stores recorded lines and lists them for the app. data is one pack file from scripts/record_voice.mjs, in base64, or with id one MP3 file. All of the pack is stored, or none is listed. A line of size 0 in it was refused by the speech tool. The same line again replaces its recording. For release tasks and the runs voice_want starts.",
    request: z.object({ id: z.string().regex(CLIP).optional(), data: z.base64().min(24).max(6_000_000) }),
    response: z.object({ added: z.number(), added_bytes: z.number(), lines: z.number(), total_bytes: z.number() }),
    async handler(ctx, args) {
      const file = fromBase64(args.data), { clips, refused } = args.id ? { clips: [{ id: args.id, bytes: mp3(file, args.id) }], refused: [] } : unpack(file), db = dbOf(ctx);
      for (const c of clips) await ctx.blobs.put(`audio-${c.id}.mp3`, c.bytes, { contentType: "audio/mpeg" }); // stored before they are listed, so the app never asks for a file that isn't there
      const sum = (o: number[]) => o.reduce((a, b) => a + b, 0), done = Date.now(); await patch(db, VOICE, Object.fromEntries(clips.map((c) => [c.id, c.bytes.length])));
      const wanted = ((await values(db, [WANTED]))[WANTED] ?? {}) as Record<string, Wanted>, came = clips.filter((c) => wanted[c.id] && !wanted[c.id]!.done); if (came.length) await patch(db, WANTED, Object.fromEntries(came.map((c) => [c.id, { done }])));
      const run = came.length && came.length === clips.length && !args.id ? wanted[came[0]!.id]!.at : 0, left = Object.keys(wanted).filter((k) => !wanted[k]!.done && !clips.some((c) => c.id === k) && (refused.includes(k) || run && wanted[k]!.at === run)); // refused by the speech tool, or missing from the pack of the run that was asked for them: the app stops waiting
      if (left.length) await patch(db, WANTED, Object.fromEntries(left.map((k) => [k, { failed: true, tries: VOICE_TRIES }])));
      const all = (await values(db, [VOICE]))[VOICE] as Record<string, number>; tellPages(ctx);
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
      tellPages(ctx);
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
      marks: z.array(z.object({ unit: z.string(), written_at: z.string(), corrected: z.string(), notes: z.array(z.string()) })).max(60).optional(),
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
      if (saved) tellPages(ctx);
      return { saved, problems, marked, questions, wrote: saved ? wrote : [] };
    },
  }),
} satisfies ActionsModule;
