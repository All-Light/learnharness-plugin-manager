# Plugin Manager for LearnHarness

Find, install, update and remove LearnHarness community plugins and themes with one click.
Install this one plugin by hand; it handles every other plugin from then on.

![Discover: every community plugin with its downloads, licence and conflicts](docs/screenshots/discover.png)

- **Every plugin on [awesome-learnharness](https://github.com/tn-lorenz/awesome-learnharness)
  and in the LearnHarness catalog** (Settings → Community plugins → Browse) is listed, with
  search. New entries on either list appear automatically within a few hours.
- **README on click.** Click a plugin to open its details and README beside the list, as in
  Settings → Community plugins → Browse. Screenshots hosted on GitHub are shown.
- **Works with the LearnHarness catalog.** Plugins listed there are installed through
  LearnHarness's own catalog installer, so Settings → Community plugins can update and
  remove them as well. The Plugin Manager never overwrites a plugin LearnHarness installed.
- **One-click install.** The plugin is downloaded, checked against the registry's checksum,
  put in the plugins folder, and enabled. No terminal, Node.js or unzipping needed.
- **Dependencies.** If a plugin needs other plugins, they are installed or enabled first,
  and their versions are checked. Disabling or uninstalling a plugin that others need
  tells you which ones would stop working.
- **Conflicts.** Plugins that clash (for example Roadmap, a fork of Learning Paths) or that
  do the same job (two activity calendars) are flagged before you install. You choose
  **Disable the other one and install**, **Install anyway**, or **Cancel**.
- **Download counts** on every plugin, and a "Most downloaded" sort.
- **Updates.** An Updates tab with **Update all**. The previous version is kept and you can
  **Roll back**.
- **Uninstall keeps your data.** A plugin's settings and records are set aside and come
  back if you install it again. You can also delete them for good.
- **Profiles.** Save the plugins you use together as a profile ("Exam prep", "Language
  practice") and switch with one click: the profile's plugins are turned on (and installed
  if missing, with what they need), your other community plugins are turned off, and their
  data stays. **Share** a profile as a few lines of readable JSON, with a copy button, to
  paste into a chat:

  ```json
  {
    "learnharnessProfile": 1,
    "name": "Exam prep",
    "learnharnessVersion": "0.8.0",
    "plugins": {
      "learning-path": "1.0.1",
      "statistics": "0.1.1"
    }
  }
  ```

  Versions are minimums: switching installs missing plugins and updates older ones, and
  leaves newer ones alone. Registries only offer each plugin's newest version, so an exact
  older version cannot be installed. **Import** lists each plugin, what happens to it and
  the version you will have, and warns where that or your LearnHarness is older than the
  profile's, before anything changes. A profile only names plugins: they are installed from
  your own registries and the LearnHarness catalog.
- **Themes** from the awesome list: preview, add and apply.
- **Your own plugins:** install any public GitHub repository's latest release
  (**Sources → Install from GitHub**), or add your own registry.

### Screenshots

**Details and README.** Click a plugin to read its README beside the list. Conflicts show
before you install.

![A plugin's details and README beside the list, with its conflict warning](docs/screenshots/details.png)

**Share a profile** as readable JSON.

![The Share dialog with a profile as JSON and a copy button](docs/screenshots/profile-share.png)

**Import a profile.** The preview shows what each plugin needs and what is turned off,
before anything changes.

![The Import dialog previewing which plugins will be installed and which turned off](docs/screenshots/profile-import.png)

## Install (new users)

1. Download **[plugin-manager.zip](https://github.com/All-Light/learnharness-plugin-manager/releases/download/registry/plugin-manager.zip)**.
2. In LearnHarness open **Settings → Community plugins**. On LearnHarness 0.8.0 and newer,
   turn off **Restricted mode** first; then use the folder button next to
   **Installed plugins** (desktop app) to open the plugins folder.
   Extract the zip into that folder. You should end up with
   `<plugins folder>/plugin-manager/dist/manifest.json`.
3. Back in **Settings → Community plugins**, click **Refresh** and turn **Plugin Manager** on.
4. Click the puzzle-piece button in the sidebar. That's it: everything else is one click.

Requires LearnHarness 0.7.0 or newer. The Plugin Manager updates itself through its own
Updates tab.

## How it works

```
awesome-learnharness list ─┐
registry/sources.json ─────┼─► registry workflow (every 6 h) ─► signed registry.json ─► Plugin Manager
authors' GitHub releases ──┘        builds source-only plugins       + built packages        in LearnHarness
```

- The **registry** is a JSON file published on this repository's
  [`registry` release](https://github.com/All-Light/learnharness-plugin-manager/releases/tag/registry),
  signed with an Ed25519 key. The plugin has the public key built in and ignores a
  registry whose signature does not verify.
- Plugins that publish a release zip are installed **from the author's own release**. The
  registry records each zip's size and SHA-256 when it is indexed, so a zip that changes
  afterwards is refused.
- Plugins that only publish source code are **built by GitHub Actions** at an exact commit
  and hosted on the `registry` release. Third-party builds run in a job without secrets
  or write access. A separate job, which runs no plugin code, re-inspects every zip and signs.
- Each run only does work for what changed. An author's release zip is downloaded
  again only when GitHub reports a different file (asset id, upload time, size), and
  source builds run only for new commits. If the finished list is identical to the
  published one, nothing is uploaded, and scheduled runs skip the test job.
  This also keeps the registry from inflating authors' download counts.
- **Download counts** come from GitHub's own counter on each release file, summed
  over all releases. For plugins installed from an author's release, that counts
  every download of the file, not only the Plugin Manager's. Nothing is reported
  from users' machines.
- **Load test.** The `plugin-health` workflow installs each plugin into a throwaway
  copy of the latest LearnHarness release, through the Plugin Manager, and records
  whether it starts. Results: *ok*, *warn* (started, but the app logged errors) or
  *error* (did not start). Only packages that changed, or a new LearnHarness release,
  are retested. Results are tied to the exact package (SHA-256). Only *error* is
  shown, on the plugin's card; installing such a plugin always asks first. The test says whether a
  plugin *works*, not whether it is *safe*: the job runs plugin code, so its output
  is validated before publishing and treated as advisory.
- The **LearnHarness catalog** (`learnharness.ai/community-plugins.json`, LearnHarness 0.8.0+)
  is read as one more source. A plugin LearnHarness installed from its catalog belongs to
  LearnHarness: it records a hash of the plugin's `dist/` and only updates or removes a build
  that still matches. So for those plugins the manager goes through LearnHarness's own
  catalog installer: install, update (LearnHarness needs the plugin off for that and a
  restart afterwards; the manager turns it and whatever needs it back on after the restart)
  and uninstall (the data stays in the plugin folder and shows under Sources → Kept data).
  A new install of a listed plugin also goes through LearnHarness, unless the registry has a
  newer version. On LearnHarness before 0.8.0 the manager installs catalog plugins itself,
  checked against the catalog's sha256.
- **READMEs** are read from GitHub: at the commit the LearnHarness catalog pins (what
  Browse shows), else at the release or commit the registry installs. They are rendered by
  LearnHarness's own Markdown renderer. Images are loaded only from GitHub (repository
  files, attachments and badges); any other image shows its alt text. When GitHub cannot be
  reached, an installed plugin's own README file is shown.
- `registry/sources.json` adds what the list can't say: relationships, notes and build
  settings. Entries on the awesome list that are not curated yet are added automatically.
  Each run writes a coverage report to the workflow summary, mapping every list entry
  to its registry entry.
- In LearnHarness, the backend downloads, verifies and unpacks packages into
  `<plugins>/<id>/dist/`. It keeps `dist.previous` for rollback and never touches
  `<id>/data/`. The frontend plans dependencies and conflicts, then uses LearnHarness's
  own Refresh and Enable so new plugins start right away. Updating a plugin that is
  already running needs a LearnHarness restart, and the manager tells you when.
- **Source checkouts** (a plugin folder with `.git`, `src` or `package.json`) are left
  alone: you update those with git.

Plugins are trusted code. They run with access to your files and network, like any app
you install. The Plugin Manager checks that you get exactly the package the registry
lists. It does not review what that package does. You are asked to acknowledge this the
first time you install something.

## For plugin authors

**Getting listed:** add your plugin to
[awesome-learnharness](https://github.com/tn-lorenz/awesome-learnharness). The registry
picks it up on its next run (at most 6 hours later). Install works best when your GitHub
release has **one zip** containing `<id>/dist/manifest.json` and the built files. Other
layouts (`dist/…`, `<id>/…`, files at the root) work too. Without a release, the
registry builds your default branch with `npm ci` and `npm run build`.

**Declaring relationships:** add a `pluginManager` block to your `manifest.json`.
LearnHarness ignores it, and the Plugin Manager reads it:

```json
{
  "apiVersion": 1,
  "id": "my-plugin",
  "pluginManager": {
    "requires": [{ "id": "roadmap", "version": ">=0.4.0" }],
    "recommends": [{ "id": "statistics", "reason": "Shows progress per roadmap." }],
    "conflicts": [{ "id": "old-plugin", "reason": "Registers the same tools." }],
    "provides": ["learning-path"]
  }
}
```

Version ranges: `1.2.3`, `>=1.2.0`, `<2.0.0`, `^1.2.0`, `~1.2.0`, `*`, combined with
spaces (AND) or `||` (OR). Conflicts apply in both directions. Two enabled plugins
with the same `provides` tag are reported as overlapping.
You can also open a pull request against `registry/sources.json`.

**Hosting your own registry:** publish a JSON file in the format of
`src/shared/registry.ts` (schema 1) over HTTPS. Optionally sign it
(`<url>.sig`, base64 Ed25519 signature over the exact bytes). Users add it under
**Sources → Add a registry**.

## Development

```sh
npm install
npm run sdk -- ../../learnharness       # type-only plugin API (for typecheck)
npm run typecheck && npm test
npm run install:local -- "<plugins folder>"   # build and install into a LearnHarness profile
```

Test with a scratch profile, never your real one:
`LH_DATA_DIR=<scratch>/data LH_AUTH_FILE=<scratch>/auth.json`.

To try the manager against a registry you serve yourself, start LearnHarness with
`PLUGIN_MANAGER_REGISTRY_URL=https://…/registry.json`. The registry must still be
signed with the key in `src/registry-key.ts`. `PLUGIN_MANAGER_APP_CATALOG_URL` does the
same for the LearnHarness catalog feed (LearnHarness's own Browse keeps using the real one).
LearnHarness 0.8.0+ starts in Restricted mode: turn community plugins on in
Settings → Community plugins before enabling the manager in a scratch profile.

Registry pipeline locally (`GITHUB_TOKEN` avoids rate limits):

```sh
GITHUB_TOKEN=$(gh auth token) npx tsx scripts/registry/resolve.ts   # registry-out/coverage.md
npx tsx scripts/registry/build-source.ts plugin-manager self "$(git rev-parse HEAD)"
npx tsx scripts/registry/assemble.ts                                 # signs with your local key
```

`npm run keygen` creates the signing key once. It writes the private key to
`~/.config/learnharness-plugin-manager/registry-signing-key.pem` and the public key to
`src/registry-key.ts`. The same PEM is stored as the repository secret
`REGISTRY_SIGNING_KEY`. Back it up: if the key is replaced, existing installs reject
new registries until they update the plugin by hand.

### Releasing

Bump `version` in `manifest.json` and `package.json` and add a `## <version>` section to
`CHANGELOG.md`. When that reaches `main`, the registry workflow builds the package, puts it
in the registry (existing installs see the update) and creates the GitHub release
`v<version>` with the package and that changelog section as its notes. The repository has
the `learnharness-plugin` topic, so LearnHarness's catalog can find those releases.

## License

AGPL-3.0-only. Bundles [fflate](https://github.com/101arrowz/fflate) (MIT).
