# Changelog

Each version's section becomes the notes of its GitHub release (`v<version>`), published
by the registry workflow when that version reaches `main`. Its `###` headings become `##`
headings there.

## 0.4.0

- Click a plugin to open its details and README beside the list, as in **Settings** → **Community plugins** → **Browse**. The README is the same one Browse shows for plugins in the LearnHarness catalog, and the one at the installed version for the others. Screenshots hosted on GitHub are shown; other images show their description.
- The plugin's actions (Install, Update, Enable, …) and links to its source and issues are at the top of the details.
- The Plugin Manager fits narrow windows: the tabs scroll sideways instead of pushing the page off the screen.

## 0.3.1

- Plugin cards no longer say a plugin starts cleanly. They only show the load test when a plugin did not start. Installing such a plugin still asks first.

## 0.3.0

### LearnHarness catalog

- Plugins from **Settings** → **Community plugins** → **Browse** now show up in the Plugin Manager too, marked *LearnHarness catalog*.
- Plugins listed there are installed through LearnHarness itself, so you can manage them in either place. The Plugin Manager never overwrites a plugin LearnHarness installed: updates and removal go through LearnHarness.
- LearnHarness only updates a plugin that is switched off, and needs a restart afterwards. The Plugin Manager switches it, and anything that needs it, off for the update and back on after the restart.

### Profiles

- New **Profiles** tab. Save the plugins you use together ("Exam prep", "Language practice") and switch with one click: the profile's plugins turn on, missing ones are installed, and your other community plugins turn off. Plugin data is kept.
- **Share** shows a profile as a few lines of JSON, with a copy button, to paste into a chat. It includes your LearnHarness version and each plugin's version.
- **Import** lists each plugin, what will happen to it and the version you will have before anything changes. Plugin versions are minimums: older plugins are updated, newer ones are left alone, and you are told when something here is older than in the profile.

### Load test

- Plugin cards show whether the plugin started cleanly in an automatic test on the latest LearnHarness. Installing a plugin that failed the test always asks first.

### Fixes

- The install instructions cover LearnHarness 0.8.0, which starts in Restricted mode.
- The Plugin Manager is no longer listed twice.

### Requirements

- LearnHarness 0.7.0 or newer; the catalog features need 0.8.0.
- Restart LearnHarness after updating the Plugin Manager to load the new version.
