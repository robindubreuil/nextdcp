// install:local — point the OpenCode configuration at a local nextdcp release.
//
//   node scripts/install.mjs            # stage the release from this checkout, then switch to it
//   node scripts/install.mjs <uri>      # switch to an already-built release URI
//
// The previous plugin URI is the rollback; the configuration is copied to a
// dated backup before any change. After the switch the install prunes: releases
// and backups nothing names any more are removed, and the output says how many.
// Exported helpers are unit-tested.

import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, delimiter, join, resolve, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import { createRelease, releasesDir } from "./release.mjs";

/** Every nextdcp plugin spec quoted in a configuration document, in order. */
const specs = (text) => [...text.matchAll(/"[^"\n]*nextdcp[^"\n]*"/g)]
  .map((match) => { try { return JSON.parse(match[0]); } catch { return match[0].slice(1, -1); } });

/** The directory a file URI names, resolved; null for any other plugin spec. */
function directoryOf(spec) {
  try {
    const parsed = new URL(spec);
    return parsed.protocol === "file:" ? resolve(fileURLToPath(parsed)) : null;
  } catch {
    return null;
  }
}

/** A path as the filesystem spells it, so a link in the way does not hide a match; the path itself when nothing is there. */
const real = (path) => realpath(path).catch(() => path);

/** The OpenCode configuration directory, following XDG over the home convention. */
export function configDir(env, home = homedir()) {
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
}

/** The registered document wins: OpenCode reads opencode.jsonc over opencode.json. */
export function findConfig(directory) {
  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const path = join(directory, name);
    if (existsSync(path)) return path;
  }
  return null;
}

function stamp(when) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    "" +
    when.getFullYear() +
    pad(when.getMonth() + 1) +
    pad(when.getDate()) +
    "-" +
    pad(when.getHours()) +
    pad(when.getMinutes()) +
    pad(when.getSeconds())
  );
}

/**
 * Swap every nextdcp plugin URI in an OpenCode configuration for `uri` —
 * only the URI strings change, the rest of the document is preserved byte for
 * byte. The original is copied to `<config>.bak-nextdcp-install-<stamp>` first.
 * Returns the previous URIs (the rollback). Refuses to invent an entry.
 */
export async function installConfig(config, uri, now = new Date()) {
  const original = await readFile(config, "utf8");
  const previous = specs(original);
  if (!previous.length) {
    throw new Error(
      `No nextdcp plugin entry found in ${config}; nothing was changed. Add\n` +
        `  { "package": ${JSON.stringify(uri)}, "options": {} }\nto its "plugins" array, then re-run.`,
    );
  }
  await writeFile(`${config}.bak-nextdcp-install-${stamp(now)}`, original);
  const staging = `${config}.staging-${process.pid}`;
  await writeFile(staging, original.replace(/"[^"\n]*nextdcp[^"\n]*"/g, JSON.stringify(uri)));
  await rename(staging, config);
  return previous;
}

/**
 * What sits at a path the installer does not own, in words: the file or
 * directory, or the link and every target of its chain, resolved — a link to
 * a link names both — and whether the last target is missing.
 */
async function occupant(link) {
  const targets = []
  for (let at = link; targets.length <= 40;) {
    const status = await lstat(at).catch((error) => { if (error.code !== "ENOENT") throw error; });
    if (status !== undefined && status.isSymbolicLink()) {
      at = resolve(dirname(at), await readlink(at));
      targets.push(at);
      continue;
    }
    const last = targets.at(-1), hops = targets.length > 1 ? ` through ${targets.slice(0, -1).join(", ")}` : "";
    if (!targets.length) return status.isDirectory() ? "a directory" : "a file";
    if (status === undefined) return `a dangling link${hops} to ${last}`;
    return `a link${hops} to ${status.isDirectory() ? "the directory " : ""}${last}`;
  }
  return "a link in a loop";
}

/**
 * Keep the ocq launcher in the user's bin directory in step with the release
 * being installed: symlink it when the release ships a CLI, remove the link
 * when a rollback target predates it. Only symlinks that resolve inside the
 * releases directory are ever touched — anything else at the path (a regular
 * file, a foreign or dangling link) is left strictly alone and said so, by
 * what it is (`what`).
 * Returns the action taken — `linked`, `removed` or `kept` — or null when
 * there is nothing to do (Windows, non-file URIs, no link to remove).
 */
export async function linkBin(uri, env = process.env, platform = process.platform, home = homedir()) {
  if (platform === "win32") return null;
  let parsed;
  try { parsed = new URL(uri); } catch { return null; }
  if (parsed.protocol !== "file:") return null;
  const releases = releasesDir(platform, env, home);
  const link = join(env.XDG_BIN_HOME || join(home, ".local", "bin"), "ocq");
  // lstat, not existsSync: a dangling symlink is still something to respect.
  let status = null;
  try { status = await lstat(link); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const managed = status !== null && status.isSymbolicLink() &&
    resolve(dirname(link), await readlink(link)).startsWith(releases + sep);
  const launcher = join(fileURLToPath(parsed), "bin", "ocq.mjs");
  if (!existsSync(launcher)) {
    if (managed) { await rm(link); return { action: "removed", path: link }; }
    return null;
  }
  if (status === null) await mkdir(dirname(link), { recursive: true });
  else if (!managed) return { action: "kept", path: link, what: await occupant(link) };
  else await rm(link);
  await symlink(launcher, link);
  return { action: "linked", path: link };
}

/** A release this young stays whatever names it: a server, another configuration or a launcher may still. */
const YOUNG = 14 * 86_400_000;
/** A staging directory this old was left by an interrupted release; a younger one may be a concurrent install's. */
const STALE = 3_600_000;
/** A release directory's name: `<version>-<16 hex digits>`. */
const RELEASE = /^\d+\.\d+\.\d+(?:-[\w.-]+)?-[0-9a-f]{16}$/;

/**
 * Remove what no longer serves a rollback, and return what went. Kept by
 * reference, never by count or age alone: the release just configured, every
 * release the two newest install backups of `config` name — the rollback steps —
 * and every release under `YOUNG` old. A release is matched as the filesystem
 * spells its path, so one reached through a link is still recognised. Of the
 * install backups the two newest stay; a hand-made backup is never touched, but
 * one that names a release removed here is reported in `dangling`. A
 * `.staging-*` directory goes once it is `STALE` old. Only release-shaped and
 * staging directories inside `releases` are ever removed. A removal that fails
 * is reported in `failed`, never thrown: the switch has already happened.
 */
export async function prune(releases, config, uri, now = new Date()) {
  const went = { releases: [], backups: [], staging: [], dangling: [], failed: [] };
  const remove = async (path, list) => {
    try {
      await rm(path, { recursive: true, force: true });
      list.push(basename(path));
    } catch (error) {
      went.failed.push(`could not remove ${path} (${error.code ?? error.message})`);
    }
  };
  const directory = dirname(config), name = basename(config), prefix = `${name}.bak-nextdcp-install-`;
  const siblings = await readdir(directory, { withFileTypes: true });
  const backups = siblings.filter((sibling) => sibling.name.startsWith(prefix)).map((sibling) => sibling.name).sort().reverse();
  const steps = await Promise.all(backups.slice(0, 2).map((backup) => readFile(join(directory, backup), "utf8")));
  const keep = new Set(await Promise.all([uri, ...steps.flatMap(specs)].map(directoryOf).filter(Boolean).map(real)));
  let entries = [];
  try { entries = await readdir(releases, { withFileTypes: true }); } catch (error) { if (error.code !== "ENOENT") throw error; }
  for (const entry of entries) {
    const path = join(releases, entry.name);
    const status = await lstat(path).catch((error) => { if (error.code !== "ENOENT") throw error; });
    if (!status?.isDirectory()) continue;
    const age = now - status.mtimeMs;
    if (entry.name.startsWith(".staging-")) { if (age >= STALE) await remove(path, went.staging); }
    else if (RELEASE.test(entry.name) && age >= YOUNG && !keep.has(await real(path))) await remove(path, went.releases);
  }
  for (const backup of backups.slice(2)) await remove(join(directory, backup), went.backups);
  // A copy beside the configuration that names a release removed here no longer restores a working plugin.
  const removed = new Set(went.releases);
  if (removed.size) for (const sibling of siblings) {
    if (!sibling.isFile() || sibling.name === name || !sibling.name.startsWith(name) || backups.includes(sibling.name)) continue;
    const text = await readFile(join(directory, sibling.name), "utf8").catch(() => "");
    const gone = specs(text).map(directoryOf).filter(Boolean).map((path) => basename(path)).find((release) => removed.has(release));
    if (gone) went.dangling.push(`${sibling.name} names the removed release ${gone}`);
  }
  return went;
}

/** Say what pruning removed, and anything about it worth knowing. */
function say(went) {
  const tally = (list, one, many) => list?.length ? `${list.length} ${list.length === 1 ? one : many}` : null;
  const counts = [tally(went.releases, "release", "releases"), tally(went.backups, "config backup", "config backups"),
    tally(went.staging, "staging directory", "staging directories")].filter(Boolean);
  if (counts.length) console.log(`Pruned: ${counts.join(", ")}`);
  for (const note of [...(went.dangling ?? []), ...(went.failed ?? [])]) console.log(`note: ${note}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const source = fileURLToPath(new URL("../", import.meta.url));
  const uri = process.argv[2] ?? pathToFileURL(await createRelease(source, releasesDir())).href;
  const config = findConfig(configDir(process.env));
  if (!config) {
    console.error(`install:local: no opencode.jsonc or opencode.json in ${configDir(process.env)}`);
    process.exit(1);
  }
  try {
    const previous = await installConfig(config, uri);
    const linked = await linkBin(uri, process.env);
    // Housekeeping after a switch that has already happened: a failure here is reported, never fatal.
    let went = {};
    try { went = await prune(releasesDir(), config, uri); } catch (error) { went = { failed: [`could not prune: ${error.message}`] }; }
    console.log(`Installed: ${uri}\nConfig: ${config} (backup kept next to it)`);
    if (linked) {
      console.log(linked.action === "linked" ? `ocq CLI: ${linked.path}`
        : linked.action === "kept" ? `ocq CLI: not linked — ${linked.path} is ${linked.what} and was left alone; remove it and install again to link this release's`
        : "ocq CLI: link removed (this release has no CLI)");
      if (linked.action === "linked" && !(process.env.PATH ?? "").split(delimiter).includes(dirname(linked.path))) {
        console.log(`note: ${dirname(linked.path)} is not on PATH yet`);
      }
    }
    say(went);
    // The rollback is said last, once pruning has shown whether it is still there.
    for (const old of previous) {
      const gone = directoryOf(old) && !existsSync(directoryOf(old));
      console.log(`Previous (rollback): ${old}${gone ? " (no longer on disk)" : ""}`);
    }
  } catch (error) {
    console.error(`install:local: ${error.message}`);
    process.exit(1);
  }
}
