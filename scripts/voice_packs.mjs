// The recorded lines as downloads: they are recorded once, attached to a GitHub Release, and fetched while the course is installed.
//   node scripts/voice_packs.mjs make <new-dir> --tag voice-1 --list listening,lessons <folders with recordings...>
//       joins the lines of these lists into files to attach to the release <tag>, and writes packs.json, the list of them
//   node scripts/voice_packs.mjs get <work-dir> [--have <file>] [--repo https://github.com/<owner>/<name>] [--pack 1.5e6]
//       downloads what voice/packs.json names, checks size and hash, and writes pack-*.bin for the action voice_add, first the lines a beginner hears first
//       --have: a saved reply of kv_get for course.voice, or of kv_export. Lines the Space has already are left out, so an update or a second try stores only the rest
// The repo holds only voice/packs.json, never the sound: git would keep every replaced recording for good.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, brotliDecompressSync, constants as z } from "node:zlib";
import { pack, tagOf } from "./record_voice.mjs";

const PACK = 4.2e6, FILE = 60e6; // one call of voice_add takes 6 MB of base64 at most, and the sound in one download: large, because someone attaches each file by hand
const root = fileURLToPath(new URL("..", import.meta.url)), sha = b => createHash("sha256").update(b).digest("hex"), json = f => JSON.parse(readFileSync(f, "utf8")), stop = why => { console.error(why); process.exit(1); };
const marked = b => /trainedAlgorithmicMedia|AI Generated/.test(tagOf(b).toString("latin1")); // Muse's terms forbid handing on a recording without its AI mark
const groups = (files, max) => { const out = [[]]; let size = 0; for (const f of files) { if (size && size + f[1].length > max) { out.push([]); size = 0; } out.at(-1).push(f); size += f[1].length; } return out.filter(g => g.length); };
export function unpack(b) {
  if (b.toString("latin1", 0, 4) !== "KRV1") throw new Error("not a pack file");
  const n = b.readUInt32LE(4); let at = 8 + n; const out = JSON.parse(b.toString("utf8", 8, at)).map(([id, size]) => [id, b.subarray(at, at += size)]);
  if (at !== b.length) throw new Error("the pack is cut off or too long"); return out;
}

function make(out, { tag, list, max }, from) {
  if (!/^[\w.-]+$/.test(tag || "") || !from.length) stop("Usage: node scripts/voice_packs.mjs make <new-dir> --tag voice-1 --list listening,lessons <folders...>");
  if (existsSync(out) && readdirSync(out).length) stop(`${out} is not empty`);
  const found = new Map(), files = [], said = []; let voice;
  for (const d of from) for (const f of readdirSync(d).sort()) {
    if (/^pack-\d+\.bin$/.test(f)) unpack(readFileSync(join(d, f))).forEach(([id, b]) => found.set(id, b));
    else if (/^gp-[0-9a-z]+\.mp3$/.test(f)) found.set(f.slice(0, -4), readFileSync(join(d, f)));
  }
  mkdirSync(out, { recursive: true });
  for (const name of list.split(",")) {
    const l0 = json(join(root, `voice/${name}.json`)), lines = l0.lines, have = lines.filter(l => found.has(l.id)), bare = have.filter(l => !marked(found.get(l.id))); voice ||= l0.voice;
    if (!have.length) stop(`No line of ${name} is in those folders`);
    if (bare.length) stop(`${bare.length} recordings of ${name} have no AI mark, so they can't be shared. Record them again: ${bare.slice(0, 5).map(l => l.text).join(", ")}`);
    const mine = groups(have.map(l => [l.id, found.get(l.id)]), Math.min(FILE, Number(max) || FILE)).map(g => { const raw = pack(g), b = brotliCompressSync(raw, { params: { [z.BROTLI_PARAM_QUALITY]: 9, [z.BROTLI_PARAM_LGWIN]: 24, [z.BROTLI_PARAM_SIZE_HINT]: raw.length } }), hash = sha(b), file = `${name}-${hash.slice(0, 10)}.krv.br`; writeFileSync(join(out, file), b); return { name: file, tag, list: name, lines: g.length, size: b.length, sha256: hash }; }); // the hash is in the name, so a changed file never hides behind an old one
    files.push(...mine); const missing = lines.filter(l => !found.has(l.id));
    said.push(`${have.length} of ${lines.length} lines of ${name} in ${mine.length} files, ${mine.reduce((n, f) => n + f.size, 0)} bytes to download, ${have.reduce((n, l) => n + found.get(l.id).length, 0)} bytes of recordings.${missing.length ? ` Not recorded: ${missing.length}, such as ${missing.slice(0, 12).map(l => l.text).join(", ")}` : ""}`);
  }
  writeFileSync(join(out, "packs.json"), JSON.stringify({ voice, files }, null, 1) + "\n"); console.log(said.join("\n"));
}

async function get(dir, { repo, have, pack: most }) {
  const { files, repo: home } = json(join(root, "voice/packs.json"));
  if (have && !existsSync(have)) stop(`--have: ${have} isn't there. Save the reply of kv_get for course.voice in that file first`);
  const stored = new Set(have ? [...readFileSync(have, "utf8").matchAll(/(gp-[0-9a-z]+)\\*"\s*:\s*[1-9]/g)].map(m => m[1]) : []); // also in a reply that was saved as text inside text
  repo ||= home; // a fork or a ZIP file has no downloads of its own
  repo ||= spawnSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" }).stdout?.trim(); repo = (repo || "").replace(/\.git$/, "").replace(/\/$/, "");
  if (files.length && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repo) && !process.env.VOICE_FROM) stop("This folder doesn't know the repository it came from. Add --repo https://github.com/<owner>/<name>, the link the person gave you");
  const turn = new Map(); // how far into its own list a line comes: the first packs then hold the start of the lessons, the story and the daily words alike
  for (const f of readdirSync(join(root, "voice")).filter(f => f.endsWith(".json") && f !== "packs.json" && !f.startsWith("new-"))) { const { lines } = json(join(root, "voice", f)); [...lines].sort((a, b) => a.unit - b.unit).forEach((l, i) => turn.set(l.id, Math.min(turn.get(l.id) ?? 1, i / lines.length))); }
  mkdirSync(dir, { recursive: true }); readdirSync(dir).filter(f => /^pack-\d+\.bin$/.test(f)).forEach(f => rmSync(join(dir, f)));
  const clips = [], bad = []; let past = 0; const good = (b, f) => b.length === f.size && sha(b) === f.sha256;
  for (const f of files) {
    const at = join(dir, f.name); if (f.name !== `${f.list}-${f.sha256.slice(0, 10)}.krv.br`) stop(`voice/packs.json: odd file name ${f.name}`);
    if (!existsSync(at) || !good(readFileSync(at), f)) { // a good file from an earlier run is kept
      const url = `${process.env.VOICE_FROM || `${repo}/releases/download/${f.tag}`}/${f.name}`, part = at + ".part", c = spawnSync("curl", ["-fsSL", "--retry", "3", "--max-time", "300", "--max-filesize", String(f.size), "-o", part, url], { encoding: "utf8" });
      if (c.status !== 0) { bad.push(`${f.name}: ${(c.stderr || String(c.error || "no answer")).trim()}`); rmSync(part, { force: true }); continue; }
      if (!good(readFileSync(part), f)) { bad.push(`${f.name}: the size or hash is wrong, so it wasn't used`); rmSync(part); continue; }
      renameSync(part, at);
    }
    const all = unpack(brotliDecompressSync(readFileSync(at), { maxOutputLength: 2 * FILE })), now = all.filter(([id]) => turn.has(id)); past += all.length - now.length; clips.push(...now.filter(([id]) => !stored.has(id))); // a line whose text has changed since is left out
  }
  clips.sort((a, b) => turn.get(a[0]) - turn.get(b[0]));
  const packs = groups(clips, Math.min(PACK, Number(most) || PACK)).map((g, i) => { const p = join(dir, `pack-${i + 1}.bin`); writeFileSync(p, pack(g)); return `${p}: ${g.length} lines, ${statSync(p).size} bytes`; });
  if (packs.length) console.log(packs.join("\n")); console.log(files.length === 0 ? "This version has no recordings to download." : `${clips.length} lines ready in ${packs.length} packs, from ${files.length - bad.length} of ${files.length} files.${stored.size ? ` The Space has ${stored.size} already.` : ""}${past ? ` Left out on purpose: ${past} lines this version no longer uses.` : ""}`);
  if (bad.length) stop("Failed, run the same command again:\n" + bad.join("\n"));
}

const [what, dir, ...rest] = process.argv.slice(2), o = {}, free = [];
for (let i = 0; i < rest.length; i++) if (rest[i].startsWith("--")) o[rest[i].slice(2)] = rest[++i]; else free.push(resolve(rest[i]));
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (what === "make" && dir) make(resolve(dir), { list: "listening", ...o }, free); else if (what === "get" && dir) await get(resolve(dir), o); else stop("Usage: node scripts/voice_packs.mjs make|get <dir> ...");
}
