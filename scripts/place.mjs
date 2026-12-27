// Puts the course into the source folder of a Space, for a first install or an update, and checks the result.
//   node scripts/place.mjs <source folder of the Space> [--slug <its slug>]
// It copies the files release.json names, takes out the other source files, such as the template's own, and leaves alone what the platform or the person owns:
// the database, blobs/ with the recordings, node_modules, build output, a name the person chose, and in space.json, package.json and bun.lock the values Muse wrote (its version, slug, schedules, SDK).
// Every file it replaces or takes out is copied to a folder first, which it names. Exit codes: 0 identical, 1 different, 2 nothing was changed.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("..", import.meta.url)), [dir, ...rest] = process.argv.slice(2), slug = rest[0] === "--slug" ? rest[1] : "korean-course";
const stop = why => { console.error(why + "\nNothing was changed."); process.exit(2); }, read = f => readFileSync(f, "utf8");
const check = d => spawnSync("node", [join(root, "scripts/release.mjs"), "check", d, join(root, "release.json")], { encoding: "utf8" });
if (!dir || dir.startsWith("-") || rest.length && !slug) stop("Usage: node scripts/place.mjs <source folder of the Space> [--slug <its slug>]");
const from = join(root, "space"), to = resolve(dir), here = check(from), files = Object.keys(JSON.parse(read(join(root, "release.json"))).files);
if (here.status !== 0) stop(`This copy of the course is damaged or incomplete. Get it again.\n${here.stdout}${here.stderr}`);
if (!["space.json", "package.json", "client", "server"].every(f => existsSync(join(to, f)))) stop(`${to} is not the source folder of a Space with its own server: space.json, package.json, client/ and server/ must be in it.`);
const into = realpathSync(to); if ((into + sep).startsWith(realpathSync(root) + sep)) stop("Name the Space's own source folder, not one inside this copy of the course.");
let was; try { was = JSON.parse(read(join(to, "space.json"))); } catch { stop("The Space's space.json can't be read."); }
if (was.slug !== slug) stop(`This Space has the slug ${was.slug}, not ${slug}. Only if it is the new, empty Space you just made for the course, or the person's own Korean Course, run the same command with --slug ${was.slug}`);

const kept = mkdtempSync(join(tmpdir(), "space-before-")), keep = f => { if (existsSync(join(to, f))) { mkdirSync(dirname(join(kept, f)), { recursive: true }); cpSync(join(to, f), join(kept, f)); } };
const sdk = /^.*"@hatch\/space-sdk": \[.*$/m, dep = o => o.dependencies?.["@hatch/space-sdk"], old = f => existsSync(join(kept, f)) ? read(join(kept, f)) : ""; // the SDK is part of the person's Muse, and bun.lock holds its hash: another Muse can have a newer one than the course was made on
const OWN = {
  "space.json": t => { const o = JSON.parse(t); for (const k of ["platformVersion", "slug", "managedCronJobs"]) if (k in was) o[k] = was[k]; if (was.name && !/^Korean Course( v[\d.]+)?$/.test(was.name)) o.name = was.name; return JSON.stringify(o, null, 2) + "\n"; },
  "package.json": t => { const o = JSON.parse(t), its = JSON.parse(old("package.json")); if (dep(its)) o.dependencies["@hatch/space-sdk"] = dep(its); return JSON.stringify(o, null, 2) + "\n"; },
  "bun.lock": t => { const now = old("bun.lock"), line = now.match(sdk)?.[0], spec = now.match(/^\s*"@hatch\/space-sdk": "[^"]*",?$/m)?.[0]; if (line) t = t.replace(sdk, () => line); if (spec) t = t.replace(/^\s*"@hatch\/space-sdk": "[^"]*",?$/m, () => spec); return t; },
};
for (const f of files) { keep(f); mkdirSync(dirname(join(to, f)), { recursive: true }); if (OWN[f]) writeFileSync(join(to, f), OWN[f](read(join(from, f)))); else cpSync(join(from, f), join(to, f)); }
const extra = check(to).stdout.split("\n").filter(l => l.startsWith("extra ")).map(l => l.replace(/^extra\s+/, "")); for (const f of extra) { keep(f); rmSync(join(to, f)); }
const end = check(to); console.log(`${files.length} files placed, ${extra.length} others taken out${extra.length ? ": " + extra.join(", ") : ""}\nThe files as they were: ${kept}\n${(end.stdout + end.stderr).trim()}`);
process.exit(end.status === 0 ? 0 : 1);
