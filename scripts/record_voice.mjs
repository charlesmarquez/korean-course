// Records the listening lines with Muse's speech tool, on Muse's own machine, and packs them for the action voice_add.
//   node scripts/record_voice.mjs <work-dir> --units 3,5-8 [--list listening|lessons|story|roots|daily] [--part 2/3] [--minutes 5] [--at-once 4] [--only 주말,길]
// --part 2/3 takes the second of three equal parts of those units.
// --at-once 4 records four lines side by side. A line that failed is tried once more, alone and with a full stop: the tool refuses a few single words such as 주말 as "a language it doesn't support".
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
const PACK = 1.5e6;
const launch = (cmd, args, input = "") => new Promise(done => { const p = spawn(cmd, args, { timeout: 60e3 }); let stdout = "", stderr = "", error; p.stdout.on("data", d => stdout += d); p.stderr.on("data", d => stderr += d); p.stdin.on("error", () => {}); p.on("error", e => { error = e; done({ status: null, stdout, stderr, error }); }); p.on("close", status => done({ status, stdout, stderr, error })); p.stdin.end(input); });

async function main([to, ...rest]) {
  const dir = to && resolve(to); // the speech tool reads a relative path from its own workspace, not from here
  const opt = (k, d) => rest.includes(k) ? rest[rest.indexOf(k) + 1] : d, units = opt("--units", "").split(",").flatMap(r => { const [a, b = a] = r.split("-").map(Number); return a ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : []; }), until = Date.now() + 60e3 * Number(opt("--minutes", 5));
  if (!dir || !units.length) { console.error("Usage: node scripts/record_voice.mjs <work-dir> --units 3,4 [--list lessons] [--part 1/2] [--minutes 5]"); process.exit(2); }
  const { voice, language, speed, lines } = JSON.parse(readFileSync(new URL(`../voice/${opt("--list", "listening")}.json`, import.meta.url), "utf8")), only = opt("--only", "").split(",").filter(Boolean), mine = lines.filter(l => units.includes(l.unit) && (!only.length || only.includes(l.text))), [part, parts] = opt("--part", "1/1").split("/").map(Number), want = mine.slice(Math.round(mine.length * (part - 1) / parts), Math.round(mine.length * part / parts)), at = l => join(dir, l.id + ".mp3"), run = (cmd, args, input) => spawnSync(cmd, args, { input, encoding: "utf8", timeout: 60e3 });
  mkdirSync(dir, { recursive: true }); let made = 0, raw = 0; const failed = new Map(), took = [];
  const record = async (l, text = l.text) => { // says what went wrong, or nothing
    const start = Date.now(), full = join(dir, l.id + ".full.mp3"), small = join(dir, l.id + ".part.mp3");
    const a = await launch(process.env.TTS || "/opt/hatch/bin/tts", ["speak", "--text-stdin", "--voice", voice, "--language", language, "--speed", String(speed), "--output", full], text);
    if (a.status !== 0 || !existsSync(full)) return `${l.text}: ${(a.stderr || a.stdout || String(a.error || "no file")).trim().slice(0, 200)}`;
    const whole = readFileSync(full), mark = tagOf(whole); raw += whole.length; if (!/trainedAlgorithmicMedia|AI Generated/.test(mark.toString("latin1"))) return `${l.text}: the file has no AI mark, so it wasn't used`;
    const b = await launch("ffmpeg", ["-y", "-v", "error", "-i", full, "-map_metadata", "-1", "-id3v2_version", "0", "-vn", "-ac", "1", "-ar", "24000", "-b:a", "48k", small]);
    if (b.status !== 0 || !existsSync(small)) return `${l.text}: ffmpeg ${(b.stderr || String(b.error || "")).trim().slice(0, 200)}`;
    writeFileSync(small, Buffer.concat([mark, readFileSync(small)]));
    renameSync(small, at(l)); rmSync(full); made++; took.push(Date.now() - start);
  };
  const go = async (left, n, end = "") => { const next = async () => { for (let l; Date.now() < until && (l = left.shift());) { const bad = await record(l, /[.?!]$/.test(l.text) ? l.text : l.text + end); if (bad) failed.set(l, bad); else failed.delete(l); } }; await Promise.all(Array.from({ length: n }, next)); };
  await go(want.filter(l => !existsSync(at(l))), Math.max(1, Math.min(6, Number(opt("--at-once", 1)) || 1))); await go([...failed.keys()], 1, ".");
  const have = want.filter(l => existsSync(at(l))), odd = []; let secs = 0, bytes = 0, packs = [[]], size = 0;
  for (const l of have) {
    const b = readFileSync(at(l)), s = Number(run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", at(l)]).stdout), pace = (l.text.replace(/[^가-힣]/g, "").length + 1) / s; secs += s || 0; bytes += b.length;
    if (!(pace > 1.5 && pace < 12)) odd.push(`${l.text}: ${s} s`); // far too long or short for its text: cut off, or with something added
    if (size + b.length > PACK) { packs.push([]); size = 0; } packs.at(-1).push([l.id, b]); size += b.length;
  }
  readdirSync(dir).filter(f => /^pack-\d+\.bin$/.test(f)).forEach(f => rmSync(join(dir, f)));
  if (have.length) packs.forEach((p, i) => { const f = join(dir, `pack-${i + 1}.bin`); writeFileSync(f, pack(p)); console.log(`${f}: ${p.length} lines, ${statSync(f).size} bytes`); });
  console.log(`Recorded ${have.length} of ${want.length} lines, ${made} of them now. ${secs.toFixed(1)} s of sound, ${bytes} bytes.${made ? ` As the tool made them: ${raw} bytes for these ${made}. Middle time a line: ${took.sort((a, b) => a - b)[took.length >> 1]} ms.` : ""}`);
  if (odd.length) console.log("Odd length, please listen:\n" + odd.join("\n")); if (failed.size) console.log("Failed:\n" + [...failed.values()].join("\n"));
  process.exit(have.length === want.length ? 0 : 1);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
