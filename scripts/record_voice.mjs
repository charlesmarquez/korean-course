// Records the listening lines with Muse's speech tool, on Muse's own machine, and packs them for the action voice_add.
//   node scripts/record_voice.mjs <work-dir> --units 3,4 [--minutes 5]
// A line that already has a file is skipped, so after a stop the same command goes on where it was. Exit code 1: some lines are missing.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// "KRV1", the length of the list in 4 bytes, the list as JSON [[id, size], ...], then the MP3 files. The server's unpack() reads it
export function pack(files) {
  const list = Buffer.from(JSON.stringify(files.map(([id, b]) => [id, b.length]))), size = Buffer.alloc(4); size.writeUInt32LE(list.length);
  return Buffer.concat([Buffer.from("KRV1"), size, list, ...files.map(f => f[1])]);
}
const PACK = 1.5e6;

function main([dir, ...rest]) {
  const opt = (k, d) => rest.includes(k) ? rest[rest.indexOf(k) + 1] : d, units = opt("--units", "").split(",").map(Number).filter(Boolean), until = Date.now() + 60e3 * Number(opt("--minutes", 5));
  if (!dir || !units.length) { console.error("Usage: node scripts/record_voice.mjs <work-dir> --units 3,4 [--minutes 5]"); process.exit(2); }
  const { voice, language, speed, lines } = JSON.parse(readFileSync(new URL("../voice/listening.json", import.meta.url), "utf8")), want = lines.filter(l => units.includes(l.unit)), at = l => join(dir, l.id + ".mp3"), run = (cmd, args, input) => spawnSync(cmd, args, { input, encoding: "utf8", timeout: 60e3 });
  mkdirSync(dir, { recursive: true }); let made = 0, raw = 0; const failed = [], took = [];
  for (const l of want) {
    if (existsSync(at(l))) continue; if (Date.now() > until) break;
    const start = Date.now(), full = join(dir, l.id + ".full.mp3"), small = join(dir, l.id + ".part.mp3");
    const a = run(process.env.TTS || "/opt/hatch/bin/tts", ["speak", "--text-stdin", "--voice", voice, "--language", language, "--speed", String(speed), "--output", full], l.text);
    if (a.status !== 0 || !existsSync(full)) { failed.push(`${l.text}: ${(a.stderr || a.stdout || String(a.error || "no file")).trim().slice(0, 200)}`); continue; }
    raw += statSync(full).size; // the mark that the sound is AI made stays, the rest of the metadata is 20 KB a file
    const b = run("ffmpeg", ["-y", "-v", "error", "-i", full, "-map_metadata", "-1", "-metadata", "comment=AI Generated", "-vn", "-ac", "1", "-ar", "24000", "-b:a", "48k", small]);
    if (b.status !== 0 || !existsSync(small)) { failed.push(`${l.text}: ffmpeg ${(b.stderr || String(b.error || "")).trim().slice(0, 200)}`); continue; }
    renameSync(small, at(l)); rmSync(full); made++; took.push(Date.now() - start);
  }
  const have = want.filter(l => existsSync(at(l))), odd = []; let secs = 0, bytes = 0, packs = [[]], size = 0;
  for (const l of have) {
    const b = readFileSync(at(l)), s = Number(run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", at(l)]).stdout), pace = l.text.replace(/[^가-힣]/g, "").length / s; secs += s || 0; bytes += b.length;
    if (!(pace > 1.5 && pace < 12)) odd.push(`${l.text}: ${s} s`); // far too long or short for its text: cut off, or with something added
    if (size + b.length > PACK) { packs.push([]); size = 0; } packs.at(-1).push([l.id, b]); size += b.length;
  }
  readdirSync(dir).filter(f => /^pack-\d+\.bin$/.test(f)).forEach(f => rmSync(join(dir, f)));
  if (have.length) packs.forEach((p, i) => { const f = join(dir, `pack-${i + 1}.bin`); writeFileSync(f, pack(p)); console.log(`${f}: ${p.length} lines, ${statSync(f).size} bytes`); });
  console.log(`Recorded ${have.length} of ${want.length} lines, ${made} of them now. ${secs.toFixed(1)} s of sound, ${bytes} bytes.${made ? ` As the tool made them: ${raw} bytes for these ${made}. Middle time a line: ${took.sort((a, b) => a - b)[took.length >> 1]} ms.` : ""}`);
  if (odd.length) console.log("Odd length, please listen:\n" + odd.join("\n")); if (failed.length) console.log("Failed:\n" + failed.join("\n"));
  process.exit(have.length === want.length ? 0 : 1);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
