// Pins and checks the source of a Muse Space, so a copy can be proven identical.
//   node scripts/release.mjs pin   <space-dir> <release.json> <version>   Claude, before handing over
//   node scripts/release.mjs check <space-dir> <release.json>   Muse, on the source the live Space was built from
// Exit codes: 0 identical, 1 differences found, 2 could not run.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const SKIP = /(^|\/)(node_modules|dist|\.space-build[^/]*|\.harness|audits|\.generated|\.bun-cache|\.git)(\/|$)|(^|\/)(\.tsbuildinfo[^/]*|\.DS_Store|app\.db[^/]*)$|^blobs(\/|$)|^(AGENTS\.md|workspace_agents\.md|icon\.webp|\.xmds-icon|DATA-PLAN\.md)$/;
const sha = b => createHash("sha256").update(b).digest("hex");

// Values the platform writes itself. Everything else in these files is still compared.
const NORMAL = {
  "space.json": t => { const o = JSON.parse(t); for (const k of ["name", "slug", "description", "platformVersion", "managedCronJobs"]) delete o[k]; return JSON.stringify(Object.entries(o).sort(([a], [b]) => a < b ? -1 : 1)); },
  "package.json": t => { const o = JSON.parse(t); delete o.name; if (o.dependencies) delete o.dependencies["@hatch/space-sdk"]; return JSON.stringify(o); },
  "drizzle/meta/_journal.json": t => JSON.stringify(JSON.parse(t)), // the build reformats it; dates and tags must still match
  "bun.lock": t => t.split("\n").filter(l => !/@hatch\/space-sdk|"name": "hatch-ts-space-/.test(l)).join("\n"),
};

function scan(dir) {
  const files = {};
  const walk = d => { for (const n of readdirSync(d).sort()) {
    const p = join(d, n), r = relative(dir, p).split(sep).join("/");
    if (SKIP.test(r)) continue;
    if (statSync(p).isDirectory()) walk(p);
    else { const b = readFileSync(p); files[r] = sha(NORMAL[r] ? NORMAL[r](b.toString("utf8")) : b); }
  } };
  walk(dir);
  return files;
}
const total = f => sha(Object.keys(f).sort().map(k => `${k} ${f[k]}\n`).join(""));

const [mode, dir, out, version] = process.argv.slice(2);
if (!["pin", "check"].includes(mode) || !dir || !out) { console.error("Usage: node scripts/release.mjs pin|check <space-dir> <release.json>"); process.exit(2); }
try {
  const files = scan(dir), names = Object.keys(files);
  if (!names.length) throw new Error(`no source files in ${dir}`);
  if (mode === "pin") {
    writeFileSync(out, JSON.stringify({ version, source: total(files), files }, null, 1) + "\n");
    console.log(`Pinned version ${version}, ${names.length} files. source ${total(files)}`);
  } else {
    const want = JSON.parse(readFileSync(out, "utf8")), bad = [];
    for (const k in want.files) if (!files[k]) bad.push("missing  " + k); else if (files[k] !== want.files[k]) bad.push("changed  " + k);
    for (const k of names) if (!want.files[k]) bad.push("extra    " + k);
    console.log(bad.length ? bad.join("\n") + `\nDIFFERENT: ${bad.length} of ${names.length} files` : `IDENTICAL: version ${want.version}, ${names.length} files. source ${total(files)}`);
    process.exit(bad.length ? 1 : 0);
  }
} catch (e) { console.error("Could not run: " + e.message); process.exit(2); }
