# Installation

Reference for nextdcp; the overview is in the [README](../README.md). The GitHub install and the required `compaction.background: false` option are in the README's [Install](../README.md#install) section; this page holds the rest of the installation notes.

**From a source checkout.** With Node 22.18+, run `npm ci` then
`npm run release:local`. Its prerequisite typechecks and runs the tests, then it
copies the shipped `src/` and `bin/` to a content-addressed release under the
user's application-data directory: `%LOCALAPPDATA%/opencode/nextdcp/releases/`
on Windows, `~/Library/Application Support/opencode/nextdcp/releases/` on
macOS, and `$XDG_DATA_HOME/opencode/nextdcp/releases/` (or `~/.local/share/…`)
on Linux. `npm run install:local` does the same and then switches OpenCode to
that release: the configuration gets a dated `*.bak-nextdcp-install-*` copy
beside it, only the nextdcp entry's package string changes — a GitHub spec is
replaced the same way — and the previous one is printed as the rollback. With
no nextdcp entry to replace it refuses and prints the one to add.

**Rollback and pruning.** The rollback is the URI on the `Previous (rollback):`
line: put it back in place of the configured package and reload. So that it is
still there when needed, an install prunes by reference, never by count or age
alone. Kept: the release just configured, the two newest
`*.bak-nextdcp-install-*` copies — the rollback steps — and every release they
name, plus any release under 14 days old, which a server, another configuration
or a launcher may still be using. Removed: the older install copies, every
other release 14 days or older, and a `.staging-*` directory an hour old or
more (an interrupted release leaves one); `Pruned:` reports the counts. A
backup made by hand, such as `opencode.json.bak-nextdcp-<date>`, is never
touched, but one that names a release just pruned no longer restores a working
plugin, and a `note:` line says so — as it does for anything that could not be
removed. Only release-shaped directories (`<version>-<16 hex digits>`) and
staging directories are ever removed from the releases directory. To switch by
hand, put the printed absolute file URI in place of the configured package,
preserving the other settings:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "compaction": { "background": false },
  "experimental": { "compaction_jobs": true },
  "plugins": [
    { "package": "file:///path/to/opencode/nextdcp/releases/<version>-<digest>", "options": {} }
  ]
}
```

`compaction.background: false` is required; `experimental.compaction_jobs: true`
is recommended, so the host carries what was in flight across a cut (the
[README](../README.md#install) says how the flag is read).

Use the actual URI printed by the release script, not the example digest. Do
not run nextdcp alongside another context-management plugin (such as
`opencode-dcp`) in the same session. Since 0.20.0 the release also carries the
`ocq` command-line inspector; `install:local` symlinks it into
`$XDG_BIN_HOME` (or `~/.local/bin`) and removes the link again when rolling
back to a release without it. It never touches an `ocq` that is not its own
symlink, and says what sits there when it finds one — a link into a checkout,
say, is left pointing there, and the line names that checkout. **Do not point a live installation at a development checkout**: the
host loads these sources directly, so an edit goes live at the next reload.
Release, deliberately change the configured package, and verify it in the
target session. The release script never overwrites an existing release or
edits OpenCode configuration; the previous package is a rollback. `npm pack`
packs the same `src/`, `bin/`, README and LICENSE without a build; no registry
release is assumed. Use `/reload` to force a reload, then check
`opencode api get /api/plugin` for
an active `nextdcp`. The TUI part is discovered from the same directory; no
separate terminal configuration is needed unless terminal plugins were disabled.
Inspect the project's explicit Location: the server's default directory may differ
from the terminal's. A local API client can pass `{ location: { directory: projectPath } }`.

**Not loaded?** A session without the plugin has no `recall` or `checkpoint_now` tool, and
nothing of nextdcp runs to say so. In the terminal the host shows a toast, `Plugin failed:
<spec>` with `Run /plugins to view details.`, and its status bar reads `1 plugin failed`;
`/plugins` lists the failure. A server started with `opencode serve` writes a `WARN` line,
`failed to load plugin` with the configured target, to
`$XDG_DATA_HOME/opencode/log/opencode.log` (`~/.local/share/opencode/log/opencode.log` by
default). Repair the entry or the source and reload. A `file:` entry also logs
`failed to check plugin update` whenever the host loads it: that one is harmless, since
update checks cover registry and Git packages only.
**Releasing.** `npm run ship -- <version> --notes-file <path>` is the whole
routine, run from a clean checkout with the notes file outside it. The file is
the version commit's message, the annotated tag's and the GitHub release's, so
its first line starts with `<version>: ` over a blank line and a body: the line
is the commit's subject and the release's title, the body its notes. `ship`
bumps `package.json`, commits, tags `v<version>`, runs `install:local` — its
typecheck and tests gate the switch — and only then pushes the branch and the
tag and releases the version on GitHub, marked Latest: nothing leaves the
machine until the release is tested and this host runs it. It refuses a wrong
subject, a notes file without its blank line and body, a dirty tree, a detached
HEAD and an existing tag before changing anything, and a failure after the
commit names the one command that finishes or undoes it.
`npm run release:gh -- --commit <sha>` (default `HEAD`) is that last step by
hand, for a version shipped before the step joined `ship` or whose release
failed. The version comes from that commit's `package.json`. The title is the
commit subject, which must start with `<version>: `, and the notes are `# nextdcp
<version>` over `## What's changed` and the commit body; `--title` and
`--notes-file` replace either. It refuses an existing release or a tag pointing
elsewhere, pushes a missing lightweight tag, and marks the release Latest unless
`--no-latest` is given, so backfill older versions first. Every `v<version>`
tag it pushes is what GitHub installs following the range pick up next.
