// Records the listening lines with Muse's speech tool, on Muse's own machine, and packs them for the action voice_add.
//   node scripts/record_voice.mjs <work-dir> --units 3,5-8 [--list listening|lessons|story|roots|daily|drills] [--part 2/3] [--minutes 5] [--at-once 4] [--only 주말,길] [--have <dir>,<dir>]
// --part 2/3 takes the second of three equal parts of those units.
// --at-once 4 records four lines side by side. A line that failed is tried once more, alone, and then in other spellings: the tool refuses some short lines such as 주말 or 커피 좋아요 as "a language it doesn't support".
// --have names the folders of earlier runs: lines with a file in one of them are left out, so a new folder gets only what is missing and the earlier packs stay as they are.
// When the tool answers that it has had too many requests (429), all lines wait half a minute and that line is tried again, until --minutes is over.
// A line that already has a file is skipped, so after a stop the same command goes on where it was. Exit code 1: some lines are missing.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// "KRV1", the length of the list in 4 bytes, the list as JSON [[id, size], ...], then the MP3 files. The server's unpack() reads it
export function pack(files) {
  const list = Buffer.from(JSON.stringify(files.map(([id, b]) => [id, b.length]))), size = Buffer.alloc(4); size.writeUInt32LE(list.length);
  return Buffer.concat([Buffer.from("KRV1"), size, list, ...files.map(f => f[1])]);
}
// The tag at the start of an MP3 file, byte for byte. In it Muse's tool marks the sound as made by AI (about 20 KB). Its terms (muse.ai/terms, 4.25) forbid removing or changing that mark, so only the sound after it is made smaller
export const tagOf = b => b.toString("latin1", 0, 3) === "ID3" ? b.subarray(0, 10 + (b[6] << 21 | b[7] << 14 | b[8] << 7 | b[9]) + (b[5] & 16 ? 10 : 0)) : b.subarray(0, 0);
// Other ways to write a line that sound the same. Each of 18 refused lines was accepted in at least one (Muse, 2026-12-25, scripts/try_refused.mjs). Dots or a comma in front add silence, so they aren't here. The Space's server has the same list for the lines it asks for
export const spellings = t => { const end = t.match(/[.?!…]*$/)[0], bare = t.slice(0, t.length - end.length); return [...new Set([`"${bare}${end || "."}"`, t.replace(/ /g, ""), `${bare}...${end}`, `${bare}~${end}`, `${bare}.`])].filter(x => x !== t); };
// The last way: the line after a sentence that is always accepted. Found on 2026-12-25; use it from now on. pauseEnd says where the line starts: the end of the first long pause, out of what ffmpeg's silencedetect prints
export const carrier = t => (/ /.test(t) ? "다음 문장입니다. " : "다음 단어입니다. ") + t;
export const pauseEnd = (log, total) => { const from = [...log.matchAll(/silence_start: ([\d.]+)/g)].map(m => +m[1]), to = [...log.matchAll(/silence_end: ([\d.]+)/g)].map(m => +m[1]), i = from.findIndex((s, k) => s > 0.5 && to[k] < total - 0.2); return i < 0 ? 0 : to[i] - 0.05; };
const PACK = 1.5e6;
const launch = (cmd, args, input = "") => new Promise(done => { const p = spawn(cmd, args, { timeout: 60e3 }); let stdout = "", stderr = "", error; p.stdout.on("data", d => stdout += d); p.stderr.on("data", d => stderr += d); p.stdin.on("error", () => {}); p.on("error", e => { error = e; done({ status: null, stdout, stderr, error }); }); p.on("close", status => done({ status, stdout, stderr, error })); p.stdin.end(input); });

async function main([to, ...rest]) {
  const dir = to && resolve(to); // the speech tool reads a relative path from its own workspace, not from here
  const opt = (k, d) => rest.includes(k) ? rest[rest.indexOf(k) + 1] : d, units = opt("--units", "").split(",").flatMap(r => { const [a, b = a] = r.split("-").map(Number); return a ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : []; }), until = Date.now() + 60e3 * Number(opt("--minutes", 5));
  if (!dir || !units.length) { console.error("Usage: node scripts/record_voice.mjs <work-dir> --units 3,4 [--list lessons] [--part 1/2] [--minutes 5]"); process.exit(2); }
  const { voice, voices = {}, language, speed, lines } = JSON.parse(readFileSync(new URL(`../voice/${opt("--list", "listening")}.json`, import.meta.url), "utf8")), only = opt("--only", "").split(",").filter(Boolean), before = opt("--have", "").split(",").filter(Boolean).map(d => resolve(d)), mine = lines.filter(l => units.includes(l.unit) && !before.some(d => existsSync(join(d, l.id + ".mp3"))) && (!only.length || only.includes(l.text))), [part, parts] = opt("--part", "1/1").split("/").map(Number), want = mine.slice(Math.round(mine.length * (part - 1) / parts), Math.round(mine.length * part / parts)), at = l => join(dir, l.id + ".mp3"), run = (cmd, args, input) => spawnSync(cmd, args, { input, encoding: "utf8", timeout: 60e3 });
  const nobody = [...new Set(want.filter(l => l.voice && !voices[l.voice]).map(l => l.voice))]; if (nobody.length) { console.error(`voice/${opt("--list")}.json names no voice of the speech tool for ${nobody.join(", ")}`); process.exit(2); }
  mkdirSync(dir, { recursive: true }); let made = 0, raw = 0; const failed = new Map(), took = [], other = [], fresh = new Set(), secsOf = l => Number(run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", at(l)]).stdout), strange = l => { const pace = (l.text.replace(/[^가-힣]/g, "").length + 1) / secsOf(l); return !(pace > 1.5 && pace < 12); }; // strange: far too long or short for its text, so cut off or with something added
  const record = async (l, text = l.text, carried = false) => { // says what went wrong, or nothing
    const start = Date.now(), full = join(dir, l.id + ".full.mp3"), small = join(dir, l.id + ".part.mp3");
    const a = await launch(process.env.TTS || "/opt/hatch/bin/tts", ["speak", "--text-stdin", "--voice", l.voice ? voices[l.voice] : voice, "--language", language, "--speed", String(l.speed || speed), "--output", full], text);
    if (a.status !== 0 || !existsSync(full)) return `${l.text}: ${(a.stderr || a.stdout || String(a.error || "no file")).trim().slice(0, 200)}`;
    const whole = readFileSync(full), mark = tagOf(whole); raw += whole.length; if (!/trainedAlgorithmicMedia|AI Generated/.test(mark.toString("latin1"))) return `${l.text}: the file has no AI mark, so it wasn't used`;
    let cut = 0; if (carried) { cut = pauseEnd((await launch("ffmpeg", ["-i", full, "-af", "silencedetect=n=-35dB:d=0.25", "-f", "null", "-"])).stderr, Number(run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", full]).stdout)); if (!cut) return `${l.text}: refused, and no pause to cut at after "${text.split(".")[0]}."`; }
    const b = await launch("ffmpeg", ["-y", "-v", "error", "-i", full, ...(cut ? ["-ss", String(cut)] : []), "-map_metadata", "-1", "-id3v2_version", "0", "-vn", ...(l.voice ? ["-af", "adelay=200:all=1"] : []), /* some headsets cut off the start of a sound, and a drill is about the start of a word */ "-ac", "1", "-ar", "24000", "-b:a", l.voice ? "96k" : "48k", small]);
    if (b.status !== 0 || !existsSync(small)) return `${l.text}: ffmpeg ${(b.stderr || String(b.error || "")).trim().slice(0, 200)}`;
    writeFileSync(small, Buffer.concat([mark, readFileSync(small)]));
    renameSync(small, at(l)); rmSync(full); fresh.add(l); made++; took.push(Date.now() - start);
  };
  let hold = 0; const limit = bad => /\b429\b|rate.?limit/i.test(bad), wait = async () => { while (Date.now() < Math.min(hold, until)) await new Promise(r => setTimeout(r, 200)); }, PAUSE = Number(process.env.PAUSE || 30e3);
  const go = async (left, n) => { const next = async () => { for (let l; await wait(), Date.now() < until && (l = left.shift());) { const bad = await record(l); if (bad) failed.set(l, bad); else failed.delete(l); if (limit(bad)) { hold = Date.now() + PAUSE; left.push(l); } } }; await Promise.all(Array.from({ length: n }, next)); };
  await go(want.filter(l => !existsSync(at(l))), Math.max(1, Math.min(6, Number(opt("--at-once", 1)) || 1))); for (const l of want) if (existsSync(at(l)) && fresh.has(l) && strange(l)) failed.set(l, "odd length"); // the tool sometimes adds seconds of something else to a short word (들: 5.3 s)
  for (const l of [...failed.keys()]) for (const t of [l.text, ...spellings(l.text), carrier(l.text)]) { await wait(); if (Date.now() > until || limit(failed.get(l))) break; const bad = await record(l, t, t === carrier(l.text)) || (strange(l) ? "odd length" : ""); if (!bad) { if (t !== l.text) other.push(`${l.text}: ${t}`); failed.delete(l); break; } failed.set(l, bad); }
  const have = want.filter(l => existsSync(at(l))), odd = []; let secs = 0, bytes = 0, packs = [[]], size = 0;
  for (const l of have) {
    const b = readFileSync(at(l)), s = secsOf(l); secs += s || 0; failed.delete(l); bytes += b.length;
    if (strange(l)) odd.push(`${l.text}: ${s} s`);
    if (size + b.length > PACK) { packs.push([]); size = 0; } packs.at(-1).push([l.id, b]); size += b.length;
  }
  readdirSync(dir).filter(f => /^pack-\d+\.bin$/.test(f)).forEach(f => rmSync(join(dir, f)));
  if (have.length) packs.forEach((p, i) => { const f = join(dir, `pack-${i + 1}.bin`); writeFileSync(f, pack(p)); console.log(`${f}: ${p.length} lines, ${statSync(f).size} bytes`); });
  console.log(`Recorded ${have.length} of ${want.length} lines, ${made} of them now. ${secs.toFixed(1)} s of sound, ${bytes} bytes.${made ? ` As the tool made them: ${raw} bytes for these ${made}. Middle time a line: ${took.sort((a, b) => a - b)[took.length >> 1]} ms.` : ""}`);
  if (other.length) console.log("Recorded in another spelling, or cut out of a longer line:\n" + other.join("\n")); if (odd.length) console.log("Odd length, please listen:\n" + odd.join("\n")); if (failed.size) console.log("Failed:\n" + [...failed.values()].join("\n"));
  process.exit(have.length === want.length ? 0 : 1);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
