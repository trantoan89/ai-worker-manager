// Builds the reply-time page: runs export.js on the machine with the awm DB, fills template.html.
//
//   node reports/reply-times/build.mjs --config ../myproject/awm.config.json
//   node reports/reply-times/build.mjs --ssh user@host --db /path/to/.awm/awm.db --name team
//   node reports/reply-times/build.mjs                      # the defaults in local.json
//   node reports/reply-times/build.mjs --json data.json     # rebuild from a saved export
//   node reports/reply-times/build.mjs --local D:/x/awm.db --prefix team- --name team --out x.html
//
// Options:
//   --config <file>     an awm config on this machine: reads its DB (<dataDir>/awm.db) and
//                       keeps only its workers, in config order (pools expanded). The team name
//                       defaults to the config's folder name, the page to reports/<name>-replies.html.
//   --ssh <user@host>   where the DB lives; export.js is piped to `node -` there
//   --key <file>        ssh identity file
//   --db <path>         DB path on that host
//   --local <path>      read a DB on this machine instead of over ssh
//   --json <file>       skip the export, use saved JSON
//   --prefix <p>        only workers whose name starts with this (default: all workers)
//   --name <n>          team name shown on the page (default awm)
//   --out <file>        output page (default reports/<name>-replies.html)
//   --save-json <file>  also keep the exported JSON
//
// Without --config, options not given come from local.json next to this file, if it exists
// (gitignored, for machine-specific defaults), e.g.
//   { "ssh": "user@host", "key": "C:/Users/me/.ssh/id_ed25519", "db": "/srv/team/.awm/awm.db",
//     "prefix": "team-", "name": "team" }
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const KEYS = ["config", "ssh", "key", "db", "local", "json", "prefix", "name", "out", "save-json"];
const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  const k = argv[i].replace(/^--/, "");
  if (!KEYS.includes(k)) throw new Error(`unknown option ${argv[i]} (options: ${KEYS.map((x) => "--" + x).join(" ")})`);
  if (argv[i + 1] === undefined) throw new Error(`${argv[i]} needs a value`);
  opt[k] = argv[i + 1];
}

let workers = null;
if (opt.config) {
  // loadConfig resolves dataDir against the config's folder and expands pools, like the daemon.
  const { loadConfig } = await import(pathToFileURL(join(here, "..", "..", "src", "config.ts")).href);
  const file = resolve(opt.config);
  const cfg = loadConfig(file);
  opt.local ??= cfg.dbPath;
  opt.prefix ??= "";
  opt.name ??= basename(dirname(file));
  workers = cfg.workers.map((w) => w.name);
} else {
  const localFile = join(here, "local.json");
  const local = existsSync(localFile) ? JSON.parse(readFileSync(localFile, "utf8")) : {};
  for (const [k, v] of Object.entries(local)) {
    if (!["ssh", "key", "db", "prefix", "name"].includes(k)) throw new Error(`${localFile}: unknown key ${k}`);
    opt[k] ??= v;
  }
  if (!opt.json && !opt.local && !(opt.ssh && opt.db)) {
    console.error("give --config <awm.config.json>, --local <db>, --ssh <user@host> --db <path>, or --json <file> (or put defaults in local.json)");
    process.exit(2);
  }
  opt.prefix ??= "";
  opt.name ??= "awm";
}
opt.out ??= join(here, "..", `${opt.name.replace(/[^\w.-]+/g, "-")}-replies.html`);

const exportArgs = [opt.prefix, ...(workers ? ["--workers", workers.join(",")] : [])];
let json;
// export.js errors go straight to stderr; on failure print one line instead of the execFileSync stack.
const run = (cmd, args, input) => {
  try {
    return execFileSync(cmd, args, { input, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["pipe", "pipe", "inherit"] });
  } catch (e) {
    console.error(`export failed: ${[cmd, ...args].join(" ")}`);
    process.exit(e.status || 1);
  }
};
if (opt.json) {
  json = readFileSync(opt.json, "utf8");
} else if (opt.local) {
  // Piped like over ssh: run from its file, the repo's "type": "module" would make export.js ESM.
  json = run(process.execPath, ["--no-warnings", "-", opt.local, ...exportArgs], readFileSync(join(here, "export.js")));
} else {
  const sshArgs = ["-T", ...(opt.key ? ["-i", opt.key] : []), opt.ssh, "node", "--no-warnings", "-", opt.db, ...exportArgs];
  json = run("ssh", sshArgs, readFileSync(join(here, "export.js")));
}
const data = JSON.parse(json);
if (opt["save-json"]) writeFileSync(opt["save-json"], json);

const title = opt.name.charAt(0).toUpperCase() + opt.name.slice(1);
const page = readFileSync(join(here, "template.html"), "utf8")
  .replaceAll("__TITLE__", title)
  .replaceAll("__TEAM__", opt.name)
  .replace("__DATA__", () => JSON.stringify(data).replace(/</g, "\\u003c"));
writeFileSync(opt.out, page);

const replied = data.rows.filter((r) => r.replied).length;
console.log(`${opt.out}: ${data.rows.length} messages, ${replied} answered, ${new Date(data.from).toLocaleString()} to ${new Date(data.to).toLocaleString()}`);
