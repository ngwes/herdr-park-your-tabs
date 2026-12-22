# Herdr Park Your Tabs

A [Herdr](https://github.com/herdrdev/herdr) plugin **for Windows** that parks a tab: it archives the tab's layout and
its agents' sessions, closes the tab, and later restores it with each session resumed in its own pane.

It saves the layout geometry, each pane's directory and label, and a reference to each agent session. It does not
copy conversation transcripts: the agent keeps those, and resuming depends on the agent still having them.

Inspired by [herdr-archive](https://github.com/yavuzhansarmaz/herdr-archive).

## Supported agents and platforms

| Agent       | Archive and resume |
| ----------- | ------------------ |
| Copilot CLI | Yes                |
| Claude Code | Yes                |

Platforms: Windows. Herdr 0.9.5 or newer.

A tab whose panes run another recognized agent cannot be archived yet. A pane running a plain shell is restored as a
shell in the same directory, without its process.

## Requirements

- Herdr 0.9.5 or newer.
- Node.js 24 or newer, with `node` on the `PATH` of the Herdr server.
- For Copilot panes: `copilot.exe` on the same `PATH`, and Herdr's Copilot integration installed
  (`herdr integration install copilot`), so that Herdr reports each pane's session ID.
- For Claude panes: `claude.exe` on the same `PATH` (the native installer puts it in `%USERPROFILE%\.local\bin`), and
  Herdr's Claude integration installed (`herdr integration install claude`), so that Herdr reports each pane's session
  ID. Claude Code installed through npm (where the process is `node.exe`) is supported only when Herdr reports its
  session, as the plugin cannot recover it from the process.

## Installation

This repository uses SHA-256 object IDs, which Herdr's installer does not expect: a plain
`herdr plugin install ngwes/herdr-park-your-tabs` fails with
`fatal: mismatched algorithms: client sha1; server sha256`, and so does installing from Herdr's plugin list.
Until that changes, tell git to use SHA-256 for the install command only. In PowerShell:

```powershell
$env:GIT_DEFAULT_HASH = 'sha256'
herdr plugin install ngwes/herdr-park-your-tabs
Remove-Item Env:GIT_DEFAULT_HASH
```

In Git Bash:

```sh
GIT_DEFAULT_HASH=sha256 herdr plugin install ngwes/herdr-park-your-tabs
```

Herdr shows what the plugin will run before installing it. To update it later, run `herdr plugin update` the
same way, with `GIT_DEFAULT_HASH` set to `sha256`. The variable only affects repositories git creates while it is set.

The plugin has no default key bindings and never edits your configuration. Add your own to Herdr's `config.toml`,
checking first that the keys are free, for example:

```toml
[[keys.command]]
key = "prefix+shift+a"
type = "plugin_action"
command = "herdr-park-your-tabs.archive-tab"
description = "Archive tab"

[[keys.command]]
key = "prefix+shift+s"
type = "plugin_action"
command = "herdr-park-your-tabs.restore"
description = "Restore archive"
```

Then apply the configuration with `herdr server reload-config`.

## Usage

### Archiving a tab

**Archive tab** opens a popup for the tab it was run from. It lists every pane with its directory, its agent and the
agent's state, plus any warnings, in one review step (`[Y/n/e to edit dirs]`):

- `Enter` or `y` confirms;
- `n` cancels;
- `e` lets you edit pane directories first. On Windows, the directory Herdr reports can be stale after a `cd`.

If the tab already has an archive (one that shares an agent session with it, or with no sessions, its name), the plugin asks whether to overwrite it (`[Y/n]`). Overwriting
pre-fills the previous description; `n` creates a new archive instead. Then it asks for an optional description
(`Enter` skips) and closes the tab.

It warns before archiving an agent that is working, blocked or in an unknown state, and before closing the last tab of
a workspace.

![Archive tab popup: three panes with their agents and directories, the warnings, and the prompts to confirm and describe the archive](docs/images/archive.png)

### Restoring a tab

**Restore archive** lists archives newest first, with the date each was closed and its description:

- Up and Down choose an archive, and `Enter` restores it; long descriptions are cut to one line, except the selected one;
- `d` deletes the selected archive for good, after you confirm with `y` (`[y/N]`);
- `Esc` or `q` cancels.

![Restore archive popup: saved tabs with date and description, the selected one showing its whole description](docs/images/restore.png)

The tab is restored into the workspace you open the list from, whichever workspace it was archived from; the plugin
never creates a workspace. If that workspace closes before the restore, nothing is restored. Archives are kept until
you overwrite or delete them.

## What to know before using it

- **Closing a tab stops its processes** and loses anything unsaved in them. Only agent sessions are resumed; other
  processes are not, and Windows cannot reliably detect every running process.
- **Archiving refuses a tab it cannot restore**: one with an agent the plugin does not support yet, or a Copilot or
  Claude pane without a valid session ID.
- **The close is checked, not atomic.** The archive is saved before the tab closes, and the panes are checked again just
  before closing. A change between that check and the close can still slip through. If the plugin says the outcome of
  the close is uncertain, check whether the tab is still open before trying again.
- **A restored tab is not proof that the agent resumed.** Check the conversation is there. Copilot is started with
  `COPILOT_DISABLE_RESUME_AUTO_CD=1` so that it stays in the directory you confirmed.
- **Claude Code resumes a session only in the directory it was started in.** In the review step, check that each
  Claude pane's directory is the one Claude was started in. If Herdr shows a stale one (see above), correct it with
  `e`; otherwise leave it unchanged. The review warns you when the tab has a Claude pane.
- **Restore refuses a session that is already open**, but it can only check the current Herdr server, not others.

## Where archives are stored

Archives are stored under Herdr's plugin state directory (`HERDR_PLUGIN_STATE_DIR`), one folder per Herdr server,
never in your projects. They hold directory paths and session IDs, so do not share them. On Windows they get only the
permissions inherited from your user folder.

## Development

You need Node.js 24 or newer.

```sh
npm test
```

`npm install` also installs Git hooks that run the tests before each commit and check its message: commits follow
[Conventional Commits](https://www.conventionalcommits.org/), because releases are made from them. Changes go to `main`
through pull requests; each merge that contains a `feat` or `fix` publishes a release, which bumps the version in
`herdr-plugin.toml` that Herdr reads.

The tests use a fake Herdr server and need no running Herdr. To try the plugin in a real Herdr, link a local copy with
`herdr plugin link <path>`, and only in an isolated setup: a separate configuration, plugin registry, state directory
and server, because the plugin closes tabs.

References: Herdr's [plugin](https://herdr.dev/docs/plugins/) and
[socket API](https://github.com/herdrdev/herdr/blob/v0.9.5/docs/next/website/src/content/docs/socket-api.mdx)
documentation.

## License

[MIT](LICENSE)
