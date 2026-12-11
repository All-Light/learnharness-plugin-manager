import type { PluginFrontendContext } from "learnharness-plugin-api";
import { appVersion, host, type HostPlugin, type HostTheme } from "./host.ts";
import type {
  Relations,
  RegistryPlugin,
  RegistryTheme,
} from "./shared/registry.ts";
import {
  checkHealth,
  mergeRelations,
  planDisable,
  planEnable,
  planInstall,
  type CatalogEntry,
  type InstalledEntry,
  type Plan,
  type PlanStep,
  type World,
} from "./shared/resolve.ts";
import { isNewer } from "./shared/semver.ts";
import {
  APP_CATALOG_NAME,
  chooseOffer,
  compatibleRelease,
  incompatibleReason,
  repositoryOf,
  type AppCatalogInfo,
  type Offer,
  type Owner,
} from "./shared/app-catalog.ts";
import {
  captureProfile,
  cleanName,
  decodeProfile,
  encodeProfile,
  planProfile,
  type Profile,
  type ProfilePlan,
  type SharedProfile,
} from "./shared/profiles.ts";
import {
  readmePage,
  splitReadme,
  type Readme,
  type ReadmeImage,
} from "./shared/readme.ts";

// ---- Data from the backend -------------------------------------------------

interface CatalogPlugin extends RegistryPlugin {
  registry: string;
  official: boolean;
  /** Its listing in the LearnHarness catalog (Settings → Community plugins → Browse). */
  appCatalog?: AppCatalogInfo;
}
interface CatalogTheme extends RegistryTheme {
  registry: string;
}
interface DiskPlugin {
  id: string;
  mode: "managed" | "developer";
  version?: string;
  name?: string;
  hasPrevious: boolean;
  previousVersion?: string;
  hasData: boolean;
  relations: Relations;
  error?: string;
}
interface RegistryStatus {
  url: string;
  name: string;
  official: boolean;
  signed: boolean;
  fetchedAt?: string;
  generatedAt?: string;
  error?: string;
  plugins: number;
  themes: number;
}
interface GitHubSource {
  repo: string;
  id: string;
  version: string;
  tag: string;
  latestVersion?: string;
}
interface Settings {
  extraRegistries: { url: string; publicKey?: string }[];
  autoRefresh: boolean;
  trustAcknowledged: boolean;
  /** Plugins to turn back on after the next restart (see backend.ts). */
  reenable: string[];
}
interface AppCatalogStatus {
  url: string;
  fetchedAt?: string;
  error?: string;
  plugins: number;
  skipped: string[];
  clashes: string[];
}
interface Overview {
  selfId: string;
  selfVersion: string;
  /** LearnHarness version as the server's package.json says (works in a browser too). */
  appVersion?: string;
  layoutOk: boolean;
  pluginsDirectory: string;
  settings: Settings;
  registries: RegistryStatus[];
  appCatalog: AppCatalogStatus;
  plugins: CatalogPlugin[];
  themes: CatalogTheme[];
  disk: DiskPlugin[];
  kept: string[];
  github: GitHubSource[];
  profiles: Profile[];
}
interface InstalledResult {
  id: string;
  version: string;
  name: string;
  replaced: boolean;
}

/** Relationships of Core plugins, which are not in any registry. */
const CORE_RELATIONS: Record<string, Relations> = {
  "drawing-pad": { provides: ["whiteboard"] },
};

const COPY_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const CHECK_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;
const CLOSE_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`;
const ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3h4v3a2 2 0 1 0 4 0V3h3v7h-3a2 2 0 1 0 0 4h3v7h-7v-3a2 2 0 1 0-4 0v3H3v-7h3a2 2 0 1 0 0-4H3V3h7z"/></svg>`;

type Tab =
  | "discover"
  | "installed"
  | "profiles"
  | "updates"
  | "themes"
  | "sources";
/** Tabs whose plugin cards open the plugin's details and README. */
const DETAIL_TABS = new Set<Tab>(["discover", "installed", "updates"]);

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: {
    className?: string;
    text?: string;
    attrs?: Record<string, string>;
  } = {},
  ...children: (Node | string | false | undefined)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.className) node.className = props.className;
  if (props.text !== undefined) node.textContent = props.text;
  for (const [k, v] of Object.entries(props.attrs ?? {}))
    node.setAttribute(k, v);
  for (const child of children) if (child) node.append(child);
  return node;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ago(iso?: string): string {
  if (!iso) return "never";
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function link(href: string, text: string): HTMLAnchorElement {
  const a = el("a", {
    text,
    className: "pm-link",
    attrs: { href, target: "_blank", rel: "noopener noreferrer" },
  });
  return a;
}

// ---- Model -----------------------------------------------------------------

class Model {
  overview: Overview | undefined;
  hostPlugins: HostPlugin[] = [];
  hostThemes: HostTheme[] = [];
  activeTheme = "default";
  /** This LearnHarness has its own catalog installer (0.8.0+). */
  appInstaller = false;
  loadError: string | undefined;
  hostError: string | undefined;
  readonly restartNeeded = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(private readonly ctx: PluginFrontendContext) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  changed() {
    for (const l of [...this.listeners]) l();
  }

  async load(refresh = false) {
    try {
      this.overview = await this.ctx.call<Overview>("overview", { refresh });
      this.loadError = undefined;
    } catch (error) {
      this.loadError = errorText(error);
    }
    await this.loadHost();
  }

  async loadHost() {
    try {
      const [{ plugins, catalog }, themes, active] = await Promise.all([
        host.plugins(),
        host.themes(),
        host.activeTheme(),
      ]);
      this.hostPlugins = plugins;
      this.appInstaller = catalog;
      this.hostThemes = themes;
      this.activeTheme = active;
      this.hostError = undefined;
      for (const p of plugins)
        if (p.restartRequired || p.error?.startsWith("Restart required"))
          this.restartNeeded.add(p.id);
    } catch (error) {
      this.hostError = errorText(error);
    }
    this.changed();
  }

  catalogById(): Map<string, CatalogPlugin> {
    return new Map((this.overview?.plugins ?? []).map((p) => [p.id, p]));
  }
  diskById(): Map<string, DiskPlugin> {
    return new Map((this.overview?.disk ?? []).map((d) => [d.id, d]));
  }
  hostById(): Map<string, HostPlugin> {
    return new Map(this.hostPlugins.map((p) => [p.id, p]));
  }

  /** The LearnHarness version: from the desktop app's user agent, else from the server. */
  appVersion(): string | undefined {
    return appVersion() ?? this.overview?.appVersion;
  }

  /** Who looks after an installed plugin; decides how it may be updated and removed. */
  owner(id: string): Owner {
    const h = this.hostById().get(id);
    if (!h) return "none";
    if (h.origin === "core") return "core";
    if (this.diskById().get(id)?.mode === "developer") return "developer";
    return h.repository ? "app-catalog" : "manager";
  }

  /** The version to install or update to, and how (see chooseOffer). */
  offer(id: string): Offer | undefined {
    const p = this.catalogById().get(id);
    if (!p) return undefined;
    const owner = this.owner(id);
    // Updating through the app means switching the plugin off first; the manager cannot do that to itself.
    if (owner === "app-catalog" && id === this.overview?.selfId)
      return undefined;
    const app = p.appCatalog
      ? compatibleRelease(p.appCatalog, this.appVersion())
      : undefined;
    return chooseOffer({
      owner,
      ...(p.package && p.version
        ? {
            registry: {
              version: p.version,
              ...(p.minAppVersion ? { minAppVersion: p.minAppVersion } : {}),
            },
          }
        : {}),
      ...(app ? { app } : {}),
      appInstaller: this.appInstaller,
    });
  }

  world(): World {
    const catalog = new Map<string, CatalogEntry>();
    const registry = this.catalogById();
    for (const p of registry.values()) {
      const offer = this.offer(p.id);
      catalog.set(p.id, {
        id: p.id,
        name: p.name,
        installable: !!offer,
        ...(offer ? { version: offer.version } : {}),
        ...(offer?.minAppVersion ? { minAppVersion: offer.minAppVersion } : {}),
        ...mergeRelations(p),
      });
    }
    const disk = this.diskById();
    const installed = new Map<string, InstalledEntry>();
    for (const h of this.hostPlugins) {
      const d = disk.get(h.id);
      // The disk is the truth: after an update the host reports the old version until restart.
      const version = d?.version ?? h.manifest?.version;
      if (!version) continue;
      installed.set(h.id, {
        id: h.id,
        name: h.manifest?.name ?? d?.name ?? h.id,
        version,
        enabled: h.enabled,
        origin: h.origin,
        managed: h.origin === "community" && d?.mode !== "developer",
        ...mergeRelations(
          d?.relations,
          registry.get(h.id),
          CORE_RELATIONS[h.id],
        ),
      });
    }
    const v = this.appVersion();
    return { catalog, installed, ...(v ? { appVersion: v } : {}) };
  }

  updates(): { plugin: CatalogPlugin; from: string; to: string }[] {
    const disk = this.diskById();
    const out: { plugin: CatalogPlugin; from: string; to: string }[] = [];
    for (const h of this.hostPlugins) {
      if (h.origin !== "community") continue;
      const p = this.catalogById().get(h.id);
      const offer = this.offer(h.id);
      const version = disk.get(h.id)?.version ?? h.manifest?.version;
      if (p && offer && version && isNewer(offer.version, version))
        out.push({ plugin: p, from: version, to: offer.version });
    }
    return out;
  }

  githubUpdates(): GitHubSource[] {
    return (this.overview?.github ?? []).filter(
      (g) => g.latestVersion && isNewer(g.latestVersion, g.version),
    );
  }
}

// ---- Activation ------------------------------------------------------------

export function activate(ctx: PluginFrontendContext) {
  const model = new Model(ctx);
  let status: { kind: "info" | "error" | "success"; text: string } | undefined;
  let busy = false;
  const setStatus = (s: typeof status) => {
    status = s;
    model.changed();
  };

  // Keep host state fresh when anything (including Settings) changes plugins.
  let pending: ReturnType<typeof setTimeout> | undefined;
  const reloadHostSoon = () => {
    clearTimeout(pending);
    pending = setTimeout(() => void model.loadHost(), 250);
  };
  ctx.cleanup(() => clearTimeout(pending));
  ctx.onAppEvent((event) => {
    if ((event as { type?: string }).type === "plugins-changed")
      reloadHostSoon();
  });
  ctx.onResync(() => void model.load());

  // READMEs are downloaded once per plugin while LearnHarness runs; Refresh downloads them again.
  const readmes = new Map<string, Promise<Readme | null>>();
  const loadReadme = (id: string): Promise<Readme | null> => {
    let readme = readmes.get(id);
    if (!readme) {
      const loading = ctx.call<Readme | null>("readme", { id });
      loading.catch(() => readmes.get(id) === loading && readmes.delete(id));
      readmes.set(id, (readme = loading));
    }
    return readme;
  };

  // ---- dialogs ----
  const choose = <T extends string>(
    title: string,
    body: (Node | string)[],
    choices: {
      label: string;
      value: T;
      variant?: "default" | "outline" | "destructive" | "secondary";
    }[],
  ): Promise<T | undefined> =>
    new Promise((resolve) => {
      let done = false;
      const finish = (value: T | undefined) => {
        if (done) return;
        done = true;
        resolve(value);
        dialog.dispose();
      };
      const content = el(
        "div",
        { className: "pm-dialog" },
        el("h2", { text: title }),
      );
      for (const part of body)
        content.append(
          typeof part === "string" ? el("p", { text: part }) : part,
        );
      const row = el("div", { className: "pm-dialog-actions" });
      content.append(row);
      const dialog = ctx.ui.openDialog(
        { title, content, onClose: () => finish(undefined) },
        { signal: ctx.signal },
      );
      for (const c of choices)
        ctx.ui.mountButton(
          row,
          {
            label: c.label,
            variant: c.variant ?? "outline",
            size: "sm",
            onClick: () => finish(c.value),
          },
          { signal: ctx.signal },
        );
    });

  const trustNotice = () =>
    el(
      "div",
      { className: "pm-notice" },
      el("strong", { text: "Plugins are trusted code. " }),
      "They run inside LearnHarness with access to your files and network, like any app you install. Community plugins are made by independent authors and are not reviewed by the LearnHarness project. Install plugins whose authors you trust.",
    );

  const list = (items: string[]) => {
    const ul = el("ul", { className: "pm-list" });
    for (const i of items) ul.append(el("li", { text: i }));
    return ul;
  };

  // ---- flows ----
  const guard = async (label: string, task: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    setStatus({ kind: "info", text: label });
    try {
      await task();
    } catch (error) {
      setStatus({ kind: "error", text: errorText(error) });
    } finally {
      busy = false;
      await model.load();
    }
  };

  /** Show problems/conflicts; resolve to the plugins to disable first, or undefined to cancel. */
  const confirmPlan = async (
    plan: Plan,
    verb: string,
  ): Promise<string[] | undefined> => {
    const name =
      model.world().catalog.get(plan.target)?.name ??
      model.world().installed.get(plan.target)?.name ??
      plan.target;
    if (plan.problems.length) {
      await choose(
        `Can't ${verb.toLowerCase()} ${name}`,
        [list(plan.problems.map((p) => p.message))],
        [{ label: "Close", value: "close" }],
      );
      return undefined;
    }
    const needsTrust =
      !model.overview?.settings.trustAcknowledged &&
      plan.steps.some((s) => s.action === "install" || s.action === "update");
    // Plugins that failed the registry's own load test always get a confirmation.
    const catalog = model.catalogById();
    const failing = plan.steps
      .filter((step) => step.action === "install" || step.action === "update")
      .flatMap((step) => {
        const h = testedPackage(
          catalog.get(step.id),
          model.offer(step.id),
        )?.health;
        return h?.status === "error"
          ? [
              `${step.name}: ${h.detail ?? "it did not start"} (tested on LearnHarness ${h.app})`,
            ]
          : [];
      });
    if (!plan.conflicts.length && !needsTrust && !failing.length) return [];
    const body: (Node | string)[] = [];
    const extra = plan.steps.filter((s) => s.id !== plan.target);
    if (extra.length)
      body.push(
        `${name} needs:`,
        list(
          extra.map(
            (s) =>
              `${s.name}${s.toVersion ? ` ${s.toVersion}` : ""} (${s.action === "enable" ? "will be enabled" : s.action === "update" ? "will be updated" : "will be installed"})`,
          ),
        ),
      );
    if (plan.conflicts.length) {
      body.push(el("p", { className: "pm-warn", text: "Possible conflicts:" }));
      body.push(
        list(
          plan.conflicts.map(
            (c) =>
              `${c.name} ↔ ${c.otherName}${c.otherOrigin === "core" ? " (Core plugin)" : ""}: ${c.reason}`,
          ),
        ),
      );
    }
    if (failing.length) {
      body.push(
        el("p", {
          className: "pm-warn",
          text: "Failed the automatic load test:",
        }),
      );
      body.push(list(failing));
      body.push(
        "It may still work on your LearnHarness version, but expect problems.",
      );
    }
    if (needsTrust) body.push(trustNotice());
    // Only already-enabled plugins can be switched off; a conflict inside the plan itself can only be accepted.
    // Switching one off also switches off the plugins that need it, so nothing is left broken.
    const world = model.world();
    const inPlan = new Set(plan.steps.map((s) => s.id));
    const conflicting = [
      ...new Set(
        plan.conflicts.filter((c) => !c.otherInPlan).map((c) => c.other),
      ),
    ];
    const dependents = conflicting
      .flatMap((id) => planDisable(world, id).map((d) => d.id))
      .filter((id) => !inPlan.has(id) && !conflicting.includes(id));
    const disable = [...new Set([...dependents, ...conflicting])];
    const blocked = dependents.some((id) => inPlan.has(id));
    const choices: {
      label: string;
      value: "swap" | "anyway" | "cancel";
      variant?: "default" | "outline";
    }[] = [];
    if (conflicting.length && !blocked) {
      const nameOf = (id: string) => world.installed.get(id)?.name ?? id;
      const also = dependents.length
        ? ` (and ${[...new Set(dependents)].map(nameOf).join(", ")}, which need${dependents.length === 1 ? "s" : ""} it)`
        : "";
      choices.push({
        label: `Disable ${conflicting.map(nameOf).join(", ")}${also} and ${verb.toLowerCase()}`,
        value: "swap",
        variant: "default",
      });
      choices.push({ label: `${verb} anyway`, value: "anyway" });
    } else {
      choices.push({
        label: needsTrust
          ? `I understand, ${verb.toLowerCase()}`
          : `${verb} anyway`,
        value: "anyway",
        variant: "default",
      });
    }
    choices.push({ label: "Cancel", value: "cancel" });
    const answer = await choose(`${verb} ${name}?`, body, choices);
    if (!answer || answer === "cancel") return undefined;
    if (needsTrust) {
      await ctx.call("settings", { trustAcknowledged: true });
      if (model.overview) model.overview.settings.trustAcknowledged = true;
    }
    return answer === "swap" ? disable : [];
  };

  /** Remember plugins to turn on after the next restart (merged with what is already remembered). */
  const turnOnAfterRestart = async (ids: string[]) => {
    if (!ids.length) return;
    const current = (await ctx.call<Settings>("settings")).reenable ?? [];
    const next = await ctx.call<Settings>("settings", {
      reenable: [...current.filter((id) => !ids.includes(id)), ...ids],
    });
    if (model.overview) model.overview.settings = next;
  };

  /**
   * Put one plan step's package on disk. Plugins the app owns, and new installs
   * of plugins in its catalog, go through the app's catalog installer; the rest
   * through the manager's own. `afterRestart` collects what to turn back on.
   */
  const download = async (
    step: PlanStep,
    world: World,
    afterRestart: string[],
    keepOff: ReadonlySet<string>,
  ) => {
    const offer = model.offer(step.id);
    if (offer?.route === "app-catalog") {
      const turnedOff: string[] = [];
      try {
        if (step.action === "update") {
          // The app only updates a plugin that is off, and enables the new version only
          // after a restart. Switch it off with what needs it; they come back on after the restart.
          for (const d of planDisable(world, step.id)) {
            if (keepOff.has(d.id)) continue; // switched off on purpose (a conflict), stays off
            await host.setEnabled(d.id, false);
            turnedOff.push(d.id);
          }
          if (world.installed.get(step.id)?.enabled) {
            await host.setEnabled(step.id, false);
            turnedOff.push(step.id);
          }
        }
        const result = await host.catalogInstall(
          step.id,
          step.action === "update" ? "Update" : "Install",
        );
        if ("restartRequired" in result) {
          // The install itself succeeded; a failure here only means the old data stays in Sources → Kept data.
          if (step.action === "install")
            await ctx.call("restore-kept", { id: step.id }).catch(() => {});
          if (result.restartRequired) model.restartNeeded.add(step.id);
          afterRestart.push(...turnedOff.reverse());
          return;
        }
        if (step.action === "update")
          throw new Error(
            `LearnHarness's catalog cannot update ${step.name} right now. Refresh the list, or update it in Settings → Community plugins.`,
          );
        // The app will not install it here (for example a folder is in the way):
        // install the catalog's release zip with the manager instead.
      } catch (error) {
        for (const id of turnedOff.reverse())
          await host.setEnabled(id, true).catch(() => {});
        throw error;
      }
    }
    const fromApp =
      offer?.route === "app-catalog" || offer?.route === "app-catalog-direct";
    const result = await ctx.call<InstalledResult>(
      "install",
      fromApp
        ? { id: step.id, source: "app-catalog", version: offer!.version }
        : { id: step.id },
    );
    if (result.replaced && world.installed.get(step.id)?.enabled)
      model.restartNeeded.add(step.id);
  };

  /** Run a plan. Returns the plugins that will only be turned on after a restart. */
  const runPlan = async (plan: Plan, disable: string[]): Promise<string[]> => {
    const world = model.world();
    for (const id of disable) {
      setStatus({
        kind: "info",
        text: `Disabling ${world.installed.get(id)?.name ?? id}…`,
      });
      await host.setEnabled(id, false);
    }
    const downloads = plan.steps.filter(
      (s) => s.action === "install" || s.action === "update",
    );
    const afterRestart: string[] = [];
    let n = 0;
    try {
      for (const step of downloads) {
        n++;
        setStatus({
          kind: "info",
          text: `${step.action === "update" ? "Updating" : "Installing"} ${step.name}${downloads.length > 1 ? ` (${n} of ${downloads.length})` : ""}…`,
        });
        await download(step, world, afterRestart, new Set(disable));
      }
      let plugins = downloads.length ? await host.refresh() : model.hostPlugins;
      // Once one plugin of the plan waits for a restart, turn the rest on after the restart
      // too, so nothing runs while something it needs is off.
      for (const step of plan.steps) {
        const now = plugins.find((p) => p.id === step.id);
        if (!now || now.enabled) continue;
        if (now.restartRequired || afterRestart.length) {
          if (!afterRestart.includes(step.id)) afterRestart.push(step.id);
          continue;
        }
        setStatus({ kind: "info", text: `Enabling ${step.name}…` });
        plugins = await host.setEnabled(step.id, true);
      }
      const failed = plan.steps
        .map((s) => plugins.find((p) => p.id === s.id))
        .filter(
          (p): p is HostPlugin =>
            !!p &&
            p.status === "error" &&
            !p.restartRequired &&
            !p.error?.startsWith("Restart required"),
        );
      if (failed.length)
        throw new Error(
          failed
            .map((p) => `${p.manifest?.name ?? p.id}: ${p.error}`)
            .join(" · "),
        );
    } finally {
      await turnOnAfterRestart(afterRestart);
    }
    return afterRestart;
  };

  const nameOf = (id: string) =>
    model.world().installed.get(id)?.name ??
    model.catalogById().get(id)?.name ??
    id;

  const finishedText = (
    plan: Plan,
    verbPast: string,
    afterRestart: string[] = [],
  ) => {
    const target = plan.steps.find((s) => s.id === plan.target);
    const extra = plan.steps
      .filter((s) => s.id !== plan.target)
      .map((s) => s.name);
    let text = `${target?.name ?? plan.target} ${verbPast}${extra.length ? `, together with ${extra.join(", ")}` : ""}.`;
    if (afterRestart.length)
      text = `${target?.name ?? plan.target} ${target?.action === "update" ? "was updated" : "was installed"}${extra.length ? `, together with ${extra.join(", ")}` : ""}. Restart LearnHarness to finish: the Plugin Manager turns ${afterRestart.map(nameOf).join(", ")} on after the restart.`;
    else if (plan.steps.some((s) => model.restartNeeded.has(s.id)))
      text += " Restart LearnHarness to load the new version.";
    const world = model.world();
    const suggestions = plan.suggestions
      .filter(
        (s) => s.installable && !planInstall(world, s.id).conflicts.length,
      )
      .map((s) => s.name);
    if (suggestions.length)
      text += ` Works well with: ${suggestions.join(", ")}.`;
    return text;
  };

  const install = (id: string) =>
    guard("Checking dependencies…", async () => {
      const plan = planInstall(model.world(), id);
      if (plan.noop) {
        setStatus({ kind: "success", text: "Already installed and enabled." });
        return;
      }
      const isUpdate = plan.steps.find((s) => s.id === id)?.action === "update";
      const disable = await confirmPlan(plan, isUpdate ? "Update" : "Install");
      if (!disable) return setStatus(undefined);
      const afterRestart = await runPlan(plan, disable);
      setStatus({
        kind: "success",
        text: finishedText(
          plan,
          isUpdate ? "was updated" : "is installed and enabled",
          afterRestart,
        ),
      });
    });

  const enable = (id: string) =>
    guard("Checking dependencies…", async () => {
      const plan = planEnable(model.world(), id);
      const disable = await confirmPlan(plan, "Enable");
      if (!disable) return setStatus(undefined);
      const afterRestart = await runPlan(plan, disable);
      setStatus({
        kind: "success",
        text: finishedText(plan, "is enabled", afterRestart),
      });
    });

  const disable = (id: string) =>
    guard("Checking what depends on it…", async () => {
      const world = model.world();
      const name = world.installed.get(id)?.name ?? id;
      const dependents = planDisable(world, id);
      if (dependents.length) {
        const answer = await choose(
          `Disable ${name}?`,
          [
            `These enabled plugins need ${name} and will be disabled too:`,
            list(dependents.map((d) => d.name)),
          ],
          [
            { label: "Disable all", value: "yes", variant: "default" },
            { label: "Cancel", value: "no" },
          ],
        );
        if (answer !== "yes") return setStatus(undefined);
      }
      for (const d of dependents) await host.setEnabled(d.id, false);
      await host.setEnabled(id, false);
      setStatus({
        kind: "success",
        text: `${[name, ...dependents.map((d) => d.name)].join(", ")} disabled.`,
      });
    });

  const uninstall = (id: string) =>
    guard("Checking what depends on it…", async () => {
      const world = model.world();
      const name = world.installed.get(id)?.name ?? id;
      const dependents = planDisable(world, id);
      const disk = model.diskById().get(id);
      const viaApp = model.owner(id) === "app-catalog";
      const body: (Node | string)[] = [];
      if (dependents.length)
        body.push(
          `These plugins need ${name} and will be disabled:`,
          list(dependents.map((d) => d.name)),
        );
      body.push(
        disk?.hasData
          ? `Its settings and records are kept, and come back if you install ${name} again.`
          : `${name} has no saved data.`,
      );
      const choices: {
        label: string;
        value: "keep" | "delete" | "cancel";
        variant?: "default" | "destructive" | "outline";
      }[] = [{ label: "Uninstall", value: "keep", variant: "default" }];
      if (disk?.hasData)
        choices.push({
          label: "Uninstall and delete its data",
          value: "delete",
          variant: "destructive",
        });
      choices.push({ label: "Cancel", value: "cancel" });
      const answer = await choose(`Uninstall ${name}?`, body, choices);
      if (!answer || answer === "cancel") return setStatus(undefined);
      for (const d of dependents) await host.setEnabled(d.id, false);
      if (world.installed.get(id)?.enabled) await host.setEnabled(id, false);
      setStatus({ kind: "info", text: `Removing ${name}…` });
      let result: { keptData: boolean } | undefined;
      const installed = model.hostById().get(id);
      if (viaApp && installed) {
        // Through the app, which keeps the data in place and needs no restart.
        try {
          await host.catalogUninstall(installed);
          if (answer === "delete") await ctx.call("forget-data", { id });
          result = { keptData: answer !== "delete" && !!disk?.hasData };
        } catch {
          /* the app refused (for example the build was changed on disk): remove it the manager's way */
        }
      }
      result ??= await ctx.call<{ keptData: boolean }>("uninstall", {
        id,
        deleteData: answer === "delete",
      });
      await host.refresh();
      model.restartNeeded.delete(id);
      setStatus({
        kind: "success",
        text: `${name} was uninstalled${result.keptData ? "; its data is kept" : ""}.`,
      });
    });

  const rollBack = (id: string) =>
    guard("Restoring the previous version…", async () => {
      if (model.owner(id) === "app-catalog")
        throw new Error(
          "Plugins installed through the LearnHarness catalog cannot be rolled back.",
        );
      const disk = model.diskById().get(id);
      const name = model.world().installed.get(id)?.name ?? id;
      const answer = await choose(
        `Roll back ${name}?`,
        [
          `This puts back version ${disk?.previousVersion ?? "(previous)"}. Restart LearnHarness afterwards to load it.`,
        ],
        [
          { label: "Roll back", value: "yes", variant: "default" },
          { label: "Cancel", value: "no" },
        ],
      );
      if (answer !== "yes") return setStatus(undefined);
      const result = await ctx.call<InstalledResult>("rollback", { id });
      await host.refresh();
      model.restartNeeded.add(id);
      setStatus({
        kind: "success",
        text: `${name} ${result.version} restored. Restart LearnHarness to load it.`,
      });
    });

  const updateAll = () =>
    guard("Checking updates…", async () => {
      const updates = model.updates();
      const afterRestart: string[] = [];
      for (const { plugin } of updates) {
        const plan = planInstall(model.world(), plugin.id);
        if (plan.problems.length || plan.conflicts.length) {
          setStatus({
            kind: "error",
            text: `${plugin.name} needs attention; update it on its own.`,
          });
          return;
        }
        afterRestart.push(...(await runPlan(plan, [])));
        await model.loadHost();
      }
      setStatus({
        kind: "success",
        text: `${updates.length} plugin${updates.length === 1 ? "" : "s"} updated. Restart LearnHarness to load the new versions${
          afterRestart.length
            ? `; the Plugin Manager turns ${[...new Set(afterRestart)].map(nameOf).join(", ")} back on after the restart`
            : ""
        }.`,
      });
    });

  const installGitHub = (repo: string) =>
    guard("Looking up the latest release…", async () => {
      // Always ask: unlike registry plugins, nothing about this one was checked.
      const answer = await choose(
        `Install from ${repo}?`,
        [
          trustNotice(),
          "This plugin is not in a registry, so nobody has checked that it installs cleanly or works with your other plugins.",
        ],
        [
          { label: "Install", value: "yes", variant: "default" },
          { label: "Cancel", value: "no" },
        ],
      );
      if (answer !== "yes") return setStatus(undefined);
      const result = await ctx.call<InstalledResult & { repo: string }>(
        "install-github",
        { repo },
      );
      const plugins = await host.refresh();
      if (result.replaced && model.hostById().get(result.id)?.enabled)
        model.restartNeeded.add(result.id);
      if (!plugins.find((p) => p.id === result.id)?.enabled)
        await host.setEnabled(result.id, true);
      setStatus({
        kind: "success",
        text: `${result.name} ${result.version} installed from ${result.repo}.`,
      });
    });

  const installTheme = (theme: CatalogTheme, apply: boolean) =>
    guard(`Adding ${theme.name}…`, async () => {
      let installed = model.hostThemes.find((t) => sameTheme(t, theme));
      if (!installed)
        installed = await host.addTheme({
          name: theme.name,
          mode: theme.mode,
          colors: theme.colors,
        });
      if (apply) await applyTheme(installed.id, theme.name);
      else
        setStatus({
          kind: "success",
          text: `${theme.name} added to Settings → Appearance.`,
        });
    });

  const applyTheme = async (id: string, name: string) => {
    await host.applyTheme(id);
    model.activeTheme = id;
    setStatus({
      kind: "success",
      text: `${name} is now your theme. Reloading the window to show it…`,
    });
    setTimeout(() => window.location.reload(), 900);
  };

  // ---- profiles ----
  const selfId = () => model.overview?.selfId ?? ctx.manifest.id;
  const profiles = () => model.overview?.profiles ?? [];

  /** The current setup, with each plugin's name and repository so a shared profile reads well elsewhere. */
  const captureCurrent = () => {
    const world = model.world();
    const catalog = model.catalogById();
    return captureProfile(world, selfId(), (id) => {
      const p = catalog.get(id);
      const name = world.installed.get(id)?.name ?? p?.name;
      const repo =
        (p && (repositoryOf(p) ?? p.appCatalog?.repository)) ??
        model.overview?.github.find((g) => g.id === id)?.repo;
      return { ...(name ? { name } : {}), ...(repo ? { repo } : {}) };
    });
  };

  const uniqueName = (name: string, except?: string) => {
    const taken = new Set(
      profiles()
        .filter((p) => p.id !== except)
        .map((p) => p.name.toLowerCase()),
    );
    let candidate = name;
    for (let i = 2; taken.has(candidate.toLowerCase()); i++)
      candidate = `${name} (${i})`;
    return candidate;
  };

  const askName = async (
    title: string,
    initial: string,
    action: string,
  ): Promise<string | undefined> => {
    const input = el("input", {
      className: "pm-input",
      attrs: {
        type: "text",
        maxlength: "80",
        "aria-label": "Profile name",
        placeholder: "For example: Exam prep",
      },
    });
    input.value = initial;
    queueMicrotask(() => input.focus());
    const answer = await choose(
      title,
      [input],
      [
        { label: action, value: "ok", variant: "default" },
        { label: "Cancel", value: "cancel" },
      ],
    );
    return answer === "ok" ? cleanName(input.value) : undefined;
  };

  /**
   * What a profile does here: each of its plugins with what will happen to it,
   * then what else switching installs or turns off. Shown before a switch that
   * installs something, and live while pasting a profile to import.
   */
  const profilePreview = (profile: SharedProfile, plan: ProfilePlan): Node[] => {
    const world = model.world();
    const steps = new Map(plan.steps.map((s) => [s.id, s]));
    const unavailable = new Map(plan.problems.map((p) => [p.id, p.message]));
    const inProfile = new Set(profile.plugins.map((p) => p.id));
    const rows = el("ul", { className: "pm-preview-list" });
    for (const plugin of profile.plugins) {
      const installed = world.installed.get(plugin.id);
      const step = steps.get(plugin.id);
      const name = installed?.name ?? world.catalog.get(plugin.id)?.name ?? plugin.name ?? plugin.id;
      const [state, tone] = unavailable.has(plugin.id)
        ? ["not available here", "bad"]
        : step?.action === "install"
          ? ["will be installed", "new"]
          : step?.action === "update"
            ? [`will be updated from ${step.fromVersion}`, "new"]
            : step?.action === "enable"
              ? ["installed, will be turned on", ""]
              : installed?.enabled
                ? ["installed and on", ""]
                : [installed ? "cannot be turned on here" : "cannot be installed here", "bad"];
      // The version it will have here, against the profile's (a minimum).
      const result = unavailable.has(plugin.id) ? undefined : (step?.toVersion ?? installed?.version);
      const behind = !!(plugin.version && result && isNewer(plugin.version, result));
      const version = result
        ? behind
          ? `${result} (profile: ${plugin.version})`
          : result
        : plugin.version
          ? `profile: ${plugin.version}`
          : "";
      const row = el(
        "li",
        { className: tone ? `pm-preview-${tone}` : "" },
        el("span", { className: "pm-preview-name", text: name }),
        el("span", { className: "pm-preview-state", text: state }),
        el("span", { className: `pm-preview-version${behind ? " pm-warn" : ""}`, text: version }),
      );
      row.title = unavailable.get(plugin.id) ?? (behind ? "Older than in the profile: nothing newer is available here." : plugin.id);
      rows.append(row);
    }
    const out: Node[] = [rows];
    const have = model.appVersion();
    if (profile.learnharnessVersion && have && isNewer(profile.learnharnessVersion, have))
      out.push(
        el("p", {
          className: "pm-warn",
          text: `Saved with LearnHarness ${profile.learnharnessVersion}; you have ${have}. Some of its plugins may need the newer LearnHarness.`,
        }),
      );
    const note = (title: string, items: string[], warn = false) => {
      if (items.length) out.push(el("p", { className: warn ? "pm-warn" : "", text: title }), list(items));
    };
    const extra = plan.steps.filter((s) => !inProfile.has(s.id));
    note(
      "Also installs, because a plugin above needs it:",
      extra.filter((s) => s.action === "install").map((s) => `${s.name}${s.toVersion ? ` ${s.toVersion}` : ""}`),
    );
    note(
      "Also updates, because a plugin above needs a newer version:",
      extra.filter((s) => s.action === "update").map((s) => `${s.name} ${s.fromVersion} → ${s.toVersion}`),
    );
    note("Also turns on, because a plugin above needs it:", extra.filter((s) => s.action === "enable").map((s) => s.name));
    note("Turns off:", plan.disable.map((p) => `${p.name}${p.origin === "core" ? " (Core plugin)" : ""}`));
    note(
      "Why some cannot be set up:",
      plan.problems.map((p) => {
        const repo = profile.plugins.find((x) => x.id === p.id)?.repo;
        return `${p.message}${repo ? ` (github.com/${repo})` : ""}`;
      }),
      true,
    );
    note("Afterwards:", plan.warnings.map((w) => w.message), true);
    const catalog = model.catalogById();
    note(
      "Failed the automatic load test:",
      plan.steps.flatMap((s) => {
        const h = s.action !== "enable" ? testedPackage(catalog.get(s.id), model.offer(s.id))?.health : undefined;
        return h?.status === "error" ? [`${s.name}: ${h.detail ?? "it did not start"} (tested on LearnHarness ${h.app})`] : [];
      }),
      true,
    );
    if (plan.noop)
      out.push(
        el("p", {
          text: plan.problems.length ? "Everything else in it is already your current setup." : "This is already your current setup.",
        }),
      );
    return out;
  };

  /**
   * Switch to a profile. Turning plugins on and off happens with one click; a
   * confirmation is shown only when the switch would install something, skip
   * plugins or leave conflicts (or when `preview` asks for it).
   */
  const runProfileSwitch = async (
    profile: Profile,
    options: { confirmed?: boolean } = {},
  ) => {
    const plan = planProfile(model.world(), profile, selfId());
    if (plan.noop) {
      setStatus({
        kind: "success",
        text: `“${profile.name}” is already your current setup${plan.problems.length ? ` (${plan.problems.length} of its plugins are not available here)` : ""}.`,
      });
      return;
    }
    const installs = plan.steps.some(
      (s) => s.action === "install" || s.action === "update",
    );
    const needsTrust = installs && !model.overview?.settings.trustAcknowledged;
    if (
      needsTrust ||
      (!options.confirmed &&
        (installs || plan.problems.length || plan.warnings.length))
    ) {
      const answer = await choose(
        `Switch to “${profile.name}”?`,
        [
          ...profilePreview(profile, plan),
          ...(needsTrust ? [trustNotice()] : []),
        ],
        [
          {
            label: needsTrust ? "I understand, switch" : "Switch",
            value: "yes",
            variant: "default",
          },
          { label: "Cancel", value: "no" },
        ],
      );
      if (answer !== "yes") return setStatus(undefined);
      if (needsTrust) {
        await ctx.call("settings", { trustAcknowledged: true });
        if (model.overview) model.overview.settings.trustAcknowledged = true;
      }
    }
    const afterRestart = await runPlan(
      {
        target: "",
        steps: plan.steps,
        problems: [],
        conflicts: [],
        suggestions: [],
        noop: false,
      },
      plan.disable.map((p) => p.id),
    );
    const on = plan.steps.map((s) => s.name);
    const parts = [
      on.length ? `turned on ${on.join(", ")}` : "",
      plan.disable.length
        ? `turned off ${plan.disable.map((p) => p.name).join(", ")}`
        : "",
    ].filter(Boolean);
    let text = `Switched to “${profile.name}”${parts.length ? `: ${parts.join("; ")}` : ""}.`;
    if (plan.problems.length)
      text += ` Skipped ${plan.problems.length} not available here.`;
    if (plan.versionNotes.length) text += ` ${plan.versionNotes.join(" ")}`;
    if (afterRestart.length)
      text += ` Restart LearnHarness to finish: the Plugin Manager turns ${afterRestart.map(nameOf).join(", ")} on after the restart.`;
    else if (plan.steps.some((s) => model.restartNeeded.has(s.id)))
      text += " Restart LearnHarness to load the new versions.";
    setStatus({ kind: "success", text });
  };

  const switchProfile = (profile: Profile) =>
    guard(`Switching to “${profile.name}”…`, () => runProfileSwitch(profile));

  const saveCurrentProfile = () =>
    guard("Saving the current setup…", async () => {
      const name = await askName(
        "Save the current setup as a profile",
        "",
        "Save",
      );
      if (!name) return setStatus(undefined);
      const captured = captureCurrent();
      const saved = await ctx.call<Profile>("profile-save", {
        name: uniqueName(name),
        ...captured,
      });
      setStatus({
        kind: "success",
        text: `Saved “${saved.name}” with ${captured.plugins.length} plugin${captured.plugins.length === 1 ? "" : "s"}.`,
      });
    });

  const renameProfile = (profile: Profile) =>
    guard("Renaming…", async () => {
      const name = await askName(
        `Rename “${profile.name}”`,
        profile.name,
        "Rename",
      );
      if (!name) return setStatus(undefined);
      await ctx.call("profile-save", {
        ...profile,
        name: uniqueName(name, profile.id),
      });
      setStatus(undefined);
    });

  const deleteProfile = (profile: Profile) =>
    guard("Deleting…", async () => {
      const answer = await choose(
        `Delete the profile “${profile.name}”?`,
        [
          "Only the profile is deleted. Plugins and their data stay as they are.",
        ],
        [
          { label: "Delete", value: "yes", variant: "destructive" },
          { label: "Cancel", value: "no" },
        ],
      );
      if (answer !== "yes") return setStatus(undefined);
      await ctx.call("profile-delete", { id: profile.id });
      setStatus({ kind: "success", text: `Deleted “${profile.name}”.` });
    });

  /** Show the profile as text to paste anywhere, with a button that copies it. */
  const shareProfile = (profile: Profile) => {
    const text = encodeProfile(profile);
    const dialog = ctx.ui.openDialog(
      {
        title: `Share ${profile.name}`,
        content: (container, signal) => {
          const box = el("textarea", {
            className: "pm-code",
            attrs: { readonly: "", rows: String(Math.min(18, text.split("\n").length)), "aria-label": "Profile to share" },
          });
          box.value = text;
          box.addEventListener("focus", () => box.select());
          const copySlot = el("span", { className: "pm-copy" });
          const feedback = el("p", { className: "pm-note", attrs: { "aria-live": "polite" } });
          const row = el("div", { className: "pm-dialog-actions" });
          container.append(
            el(
              "div",
              { className: "pm-dialog" },
              el("h2", { text: `Share “${profile.name}”` }),
              el("p", { text: "Paste this anywhere, for example in a chat message. Others add it under Plugin Manager → Profiles → Import." }),
              el("div", { className: "pm-copy-wrap" }, box, copySlot),
              feedback,
              el("p", {
                className: "pm-note",
                text: `It lists each plugin with the version you have${profile.learnharnessVersion ? ", and your LearnHarness version" : ""}. Importing installs the plugins from the importer's own plugin lists, after a preview, and updates any that are older.`,
              }),
              row,
            ),
          );
          let reset: ReturnType<typeof setTimeout> | undefined;
          signal.addEventListener("abort", () => clearTimeout(reset));
          const copy = ctx.ui.mountButton(
            copySlot,
            {
              label: "Copy to clipboard",
              icon: COPY_ICON,
              iconOnly: true,
              variant: "ghost",
              size: "icon-sm",
              title: "Copy to clipboard",
              onClick: async () => {
                let ok = false;
                try {
                  await navigator.clipboard.writeText(text);
                  ok = true;
                } catch {
                  // No clipboard API (or no permission): fall back to copying the selected text.
                  box.focus();
                  box.select();
                  ok = document.execCommand("copy");
                }
                copy.update({ icon: ok ? CHECK_ICON : COPY_ICON, label: ok ? "Copied" : "Copy to clipboard" });
                feedback.textContent = ok ? "Copied to the clipboard." : "Could not copy automatically: the text is selected, press Ctrl+C.";
                clearTimeout(reset);
                reset = setTimeout(() => copy.update({ icon: COPY_ICON, label: "Copy to clipboard" }), 2000);
              },
            },
            { signal },
          );
          ctx.ui.mountButton(row, { label: "Done", variant: "default", size: "sm", onClick: () => dialog.dispose() }, { signal });
        },
      },
      { signal: ctx.signal },
    );
  };

  /** Save an imported profile, then switch to it if asked (the dialog already showed what that does). */
  const addImported = (shared: SharedProfile, andSwitch: boolean) =>
    guard("Adding the profile…", async () => {
      const saved = await ctx.call<Profile>("profile-save", { ...shared, name: uniqueName(shared.name) });
      if (andSwitch) await runProfileSwitch(saved, { confirmed: true });
      else setStatus({ kind: "success", text: `Added “${saved.name}”.` });
    });

  /** Paste a shared profile; the preview below the text box updates as you paste or type. */
  const openImport = () => {
    const dialog = ctx.ui.openDialog(
      {
        title: "Import a profile",
        content: (container, signal) => {
          let parsed: SharedProfile | undefined;
          const box = el("textarea", {
            className: "pm-code",
            attrs: {
              rows: "8",
              "aria-label": "Profile to import",
              placeholder: '{\n  "name": "Exam prep",\n  "plugins": ["learning-path", "statistics"]\n}',
            },
          });
          const preview = el("div", { className: "pm-preview", attrs: { "aria-live": "polite" } });
          const row = el("div", { className: "pm-dialog-actions" });
          container.append(
            el(
              "div",
              { className: "pm-dialog" },
              el("h2", { text: "Import a profile" }),
              el("p", { text: "Paste a profile someone shared with you. You see which plugins it installs before anything changes." }),
              box,
              preview,
              row,
            ),
          );
          const close = () => dialog.dispose();
          const pick = (andSwitch: boolean) => () => {
            if (!parsed) return;
            const shared = parsed;
            close();
            void addImported(shared, andSwitch);
          };
          const addSwitch = ctx.ui.mountButton(
            row,
            { label: "Add and switch to it", variant: "default", size: "sm", disabled: true, onClick: pick(true) },
            { signal },
          );
          const add = ctx.ui.mountButton(row, { label: "Add", variant: "outline", size: "sm", disabled: true, onClick: pick(false) }, { signal });
          ctx.ui.mountButton(row, { label: "Cancel", variant: "outline", size: "sm", onClick: close }, { signal });
          const update = () => {
            parsed = undefined;
            preview.replaceChildren();
            if (box.value.trim()) {
              try {
                parsed = decodeProfile(box.value);
                const count = parsed.plugins.length;
                preview.append(
                  el(
                    "p",
                    {},
                    el("strong", { text: parsed.name }),
                    ` · ${count} plugin${count === 1 ? "" : "s"}${parsed.learnharnessVersion ? ` · saved with LearnHarness ${parsed.learnharnessVersion}` : ""}`,
                  ),
                  ...profilePreview(parsed, planProfile(model.world(), parsed, selfId())),
                );
              } catch (error) {
                preview.append(el("p", { className: "pm-error", text: errorText(error) }));
              }
            }
            addSwitch.update({ disabled: !parsed });
            add.update({ disabled: !parsed });
          };
          box.addEventListener("input", update);
          queueMicrotask(() => box.focus());
        },
      },
      { signal: ctx.signal },
    );
  };

  /**
   * Turn plugins back on that the app's catalog needed off for an update. Runs
   * when LearnHarness starts (the manager's frontend loads with the window), so
   * they come back without opening the Plugin Manager. A plugin still waiting
   * for a restart stays on the list; one that is gone or already on is dropped.
   */
  const turnOnAfterStart = async () => {
    const pending = (await ctx.call<Settings>("settings")).reenable ?? [];
    if (!pending.length) return;
    const { plugins } = await host.plugins();
    const left: string[] = [];
    const turnedOn: string[] = [];
    for (const id of pending) {
      const p = plugins.find((x) => x.id === id);
      if (!p || p.enabled) continue;
      if (p.restartRequired) {
        left.push(id);
        continue;
      }
      try {
        await host.setEnabled(id, true);
        turnedOn.push(p.manifest?.name ?? id);
      } catch {
        /* stays off; the Installed tab shows why */
      }
    }
    await ctx.call("settings", { reenable: left });
    if (turnedOn.length)
      setStatus({
        kind: "success",
        text: `Turned ${turnedOn.join(", ")} back on after the update.`,
      });
  };
  void turnOnAfterStart().catch(() => {});

  // ---- registration ----
  ctx.registerView({
    id: "plugins",
    name: "Plugin Manager",
    mount(container, signal) {
      return mountView(container, signal);
    },
  });
  ctx.registerAction({
    id: "open",
    name: "Plugin Manager",
    icon: ICON,
    run: () => ctx.app.openView("plugins"),
  });
  ctx.placeAction({
    id: "open-sidebar",
    actionId: "open",
    location: "sidebar",
  });
  ctx.registerSettings((container: HTMLElement, signal: AbortSignal) => {
    {
      const wrap = el("div", { className: "pm-settings" });
      container.append(wrap);
      const rowsFor = (settings: Settings) => [
        {
          type: "toggle" as const,
          key: "autoRefresh",
          label: "Check the registry automatically",
          description:
            "Look for new plugins and updates every few hours while the Plugin Manager is open.",
          value: settings.autoRefresh,
          onChange: async (value: boolean) => {
            const next = await ctx.call<Settings>("settings", {
              autoRefresh: value,
            });
            if (model.overview) model.overview.settings = next;
            rows.update({ rows: rowsFor(next) });
          },
        },
      ];
      const rows = ctx.ui.mountSettingsRows(
        wrap,
        {
          rows: rowsFor(
            model.overview?.settings ?? {
              autoRefresh: true,
              extraRegistries: [],
              trustAcknowledged: false,
              reenable: [],
            },
          ),
        },
        { signal },
      );
      void ctx
        .call<Settings>("settings")
        .then((s) => !signal.aborted && rows.update({ rows: rowsFor(s) }));
      const actions = el("div", { className: "pm-settings-actions" });
      wrap.append(actions);
      ctx.ui.mountButton(
        actions,
        {
          label: "Open Plugin Manager",
          icon: ICON,
          onClick: () => ctx.app.openView("plugins"),
        },
        { signal },
      );
    }
  });

  // ---- view ----
  function mountView(container: HTMLElement, signal: AbortSignal) {
    let tab: Tab = "discover";
    let query = "";
    let sort: "popular" | "name" = "popular";
    /** The plugin whose details and README are open beside the list. */
    let selected: string | undefined;
    const root = el("div", { className: "pm" });
    const tabs = el("div", {
      className: "pm-tabs",
      attrs: { role: "tablist" },
    });
    const search = el("input", {
      className: "pm-search",
      attrs: {
        type: "search",
        placeholder: "Search plugins and themes",
        "aria-label": "Search plugins and themes",
      },
    });
    const refreshSlot = el("span");
    const head = el("div", { className: "pm-head" }, tabs, search, refreshSlot);
    const statusBar = el("div", {
      className: "pm-status",
      attrs: { "aria-live": "polite" },
    });
    const body = el("div", { className: "pm-body" });
    // The details pane stays in place across renders, so its README and scroll position survive.
    const detailHead = el("div", { className: "pm-detail-head" });
    const readmeBox = el("div", { className: "pm-readme" });
    const detail = el("section", { className: "pm-detail" }, detailHead, readmeBox);
    detail.hidden = true;
    const main = el("div", { className: "pm-main" }, body, detail);
    root.append(head, statusBar, main);
    container.append(root);

    ctx.ui.mountButton(
      refreshSlot,
      {
        label: "Refresh",
        variant: "outline",
        size: "sm",
        onClick: () =>
          guard("Downloading the plugin list…", async () => {
            readmes.clear();
            readmeFor = undefined;
            await model.load(true);
            setStatus({
              kind: "success",
              text: "The plugin list is up to date.",
            });
          }),
      },
      { signal },
    );
    search.addEventListener("input", () => {
      query = search.value.trim().toLowerCase();
      render();
    });

    let renderScope: AbortController | undefined;
    let readmeScope: AbortController | undefined;
    /** The plugin whose README is in readmeBox. */
    let readmeFor: string | undefined;
    signal.addEventListener("abort", () => {
      renderScope?.abort();
      readmeScope?.abort();
    });

    /** Open a plugin's details (or close them), keeping focus on its card in the list. */
    const select = (id: string | undefined) => {
      const focus = id ?? selected;
      selected = id;
      render();
      const card =
        focus &&
        body.querySelector<HTMLElement>(
          `[data-plugin-id="${CSS.escape(focus)}"]`,
        );
      if (card) {
        card.focus({ preventScroll: true });
        card.scrollIntoView({ block: "nearest" });
      }
    };

    const button = (
      parent: HTMLElement,
      label: string,
      onClick: () => unknown,
      variant:
        | "default"
        | "outline"
        | "secondary"
        | "ghost"
        | "destructive" = "outline",
      disabled = false,
    ) =>
      ctx.ui.mountButton(
        parent,
        {
          label,
          variant,
          size: "sm",
          disabled: disabled || busy,
          onClick: async () => void (await onClick()),
        },
        { signal: renderScope!.signal },
      );

    const badge = (parent: HTMLElement, text: string, color?: string) =>
      ctx.ui.mountBadge(
        parent,
        { text, ...(color ? { color } : {}) },
        { signal: renderScope!.signal },
      );

    const matches = (...fields: (string | undefined)[]) =>
      !query || fields.some((f) => f?.toLowerCase().includes(query));

    function renderTabs() {
      tabs.replaceChildren();
      const updates = model.updates().length + model.githubUpdates().length;
      const installedCount = model.hostPlugins.filter(
        (p) => p.origin === "community",
      ).length;
      const entries: [Tab, string][] = [
        ["discover", "Discover"],
        [
          "installed",
          `Installed${installedCount ? ` (${installedCount})` : ""}`,
        ],
        ["profiles", "Profiles"],
        ["updates", `Updates${updates ? ` (${updates})` : ""}`],
        ["themes", "Themes"],
        ["sources", "Sources"],
      ];
      for (const [id, label] of entries) {
        const b = el("button", {
          className: `pm-tab${tab === id ? " pm-tab-active" : ""}`,
          text: label,
          attrs: {
            role: "tab",
            "aria-selected": String(tab === id),
            type: "button",
          },
        });
        b.addEventListener("click", () => {
          tab = id;
          selected = undefined;
          render();
        });
        tabs.append(b);
      }
    }

    function renderStatus() {
      statusBar.replaceChildren();
      statusBar.className = "pm-status";
      const notes: HTMLElement[] = [];
      if (status)
        notes.push(
          el("div", {
            className: `pm-msg pm-msg-${status.kind}`,
            text: status.text,
          }),
        );
      if (model.loadError)
        notes.push(
          el("div", {
            className: "pm-msg pm-msg-error",
            text: `Could not load the plugin list: ${model.loadError}`,
          }),
        );
      if (model.hostError)
        notes.push(
          el("div", {
            className: "pm-msg pm-msg-error",
            text: `Could not read LearnHarness's plugin list (${model.hostError}). You can still enable plugins in Settings → Community plugins.`,
          }),
        );
      const o = model.overview;
      if (o && !o.layoutOk)
        notes.push(
          el("div", {
            className: "pm-msg pm-msg-error",
            text: "The Plugin Manager runs from a source checkout or an unusual folder, so it cannot install plugins. Install its release zip into the plugins folder.",
          }),
        );
      for (const r of o?.registries ?? [])
        if (r.error)
          notes.push(
            el("div", {
              className: "pm-msg pm-msg-error",
              text: `${r.official ? "The Plugin Manager registry" : r.url} could not be updated: ${r.error}${r.fetchedAt ? ` (showing the copy from ${ago(r.fetchedAt)})` : ""}`,
            }),
          );
      const app = o?.appCatalog;
      if (app?.error)
        notes.push(
          el("div", {
            className: "pm-msg pm-msg-error",
            text: `The ${APP_CATALOG_NAME} could not be updated: ${app.error}${app.fetchedAt ? ` (showing the copy from ${ago(app.fetchedAt)})` : ""}`,
          }),
        );
      if (model.restartNeeded.size) {
        const names = [...model.restartNeeded].map(
          (id) => model.world().installed.get(id)?.name ?? id,
        );
        notes.push(
          el("div", {
            className: "pm-msg pm-msg-info",
            text: `Restart LearnHarness to finish the changes to ${names.join(", ")}.`,
          }),
        );
      }
      for (const issue of checkHealth(model.world()))
        notes.push(
          el("div", { className: "pm-msg pm-msg-warn", text: issue.message }),
        );
      statusBar.append(...notes);
    }

    function relationsLine(
      p: { id: string } & Relations,
    ): HTMLElement | undefined {
      const world = model.world();
      const name = (id: string) =>
        world.installed.get(id)?.name ?? world.catalog.get(id)?.name ?? id;
      const parts: HTMLElement[] = [];
      if (p.requires?.length)
        parts.push(
          el("span", {
            text: `Requires: ${p.requires.map((d) => `${name(d.id)}${d.version ? ` ${d.version}` : ""}`).join(", ")}`,
          }),
        );
      if (p.recommends?.length)
        parts.push(
          el("span", {
            text: `Works well with: ${p.recommends.map((r) => name(r.id)).join(", ")}`,
          }),
        );
      const conflicts = new Map<string, string>();
      for (const c of p.conflicts ?? []) conflicts.set(c.id, c.reason);
      for (const other of world.catalog.values())
        for (const c of other.conflicts ?? [])
          if (c.id === p.id && !conflicts.has(other.id))
            conflicts.set(other.id, c.reason);
      if (conflicts.size) {
        const span = el("span", { className: "pm-conflict" });
        span.textContent = `Conflicts with: ${[...conflicts.keys()]
          .map(
            (id) =>
              `${name(id)}${world.installed.get(id)?.enabled ? " (enabled)" : ""}`,
          )
          .join(", ")}`;
        span.title = [...conflicts.entries()]
          .map(([id, r]) => `${name(id)}: ${r}`)
          .join("\n");
        parts.push(span);
      }
      const provides = p.provides ?? [];
      const overlaps = [...world.installed.values()].filter(
        (i) =>
          i.enabled &&
          i.id !== p.id &&
          i.provides?.some((t) => provides.includes(t)) &&
          !conflicts.has(i.id),
      );
      if (overlaps.length)
        parts.push(
          el("span", {
            className: "pm-conflict",
            text: `Similar to enabled: ${overlaps.map((o) => o.name).join(", ")}`,
          }),
        );
      if (!parts.length) return undefined;
      return el("div", { className: "pm-relations" }, ...parts);
    }

    /** A plugin in a list: the full card, or a compact one while a plugin's details are open. */
    function pluginCard(
      p: CatalogPlugin | undefined,
      h: HostPlugin | undefined,
    ): HTMLElement {
      const id = p?.id ?? h!.id;
      if (selected) return compactCard(p, h);
      const card = pluginPanel(p, h, false);
      if (h?.origin !== "core") {
        card.classList.add("pm-card-openable");
        card.addEventListener("click", (event) => {
          // Buttons and links keep their own job; selecting text does not open the plugin.
          const target = event.target as Element | null;
          if (
            target?.closest("a, button, input, select, textarea, label") ||
            window.getSelection()?.toString()
          )
            return;
          select(id);
        });
      }
      return card;
    }

    function compactCard(
      p: CatalogPlugin | undefined,
      h: HostPlugin | undefined,
    ): HTMLElement {
      const id = p?.id ?? h!.id;
      const name = h?.manifest?.name ?? p?.name ?? id;
      const author = p?.author ?? h?.manifest?.author;
      const description = p?.description || h?.manifest?.description;
      const state = !h
        ? undefined
        : h.origin === "core"
          ? "Core"
          : h.enabled
            ? "Enabled"
            : "Disabled";
      const active = id === selected;
      const meta = el("span", { className: "pm-compact-meta" });
      const facts: (string | HTMLElement)[] = [];
      if (author) facts.push(`by ${author}`);
      if (state) facts.push(state);
      if (p?.downloads !== undefined)
        facts.push(
          el("span", {
            text: `↓ ${formatCount(p.downloads)}`,
            attrs: {
              title: `${p.downloads.toLocaleString()} downloads of this plugin's release files on GitHub`,
            },
          }),
        );
      facts.forEach((fact, i) => meta.append(...(i ? [" · ", fact] : [fact])));
      const parts = [
        el("span", { className: "pm-compact-name", text: name }),
        meta,
        description &&
          el("span", { className: "pm-compact-desc", text: description }),
      ];
      const className = `pm-card pm-card-compact${active ? " pm-card-active" : ""}`;
      // Core plugins have no details here: Settings → Core plugins manages them.
      if (h?.origin === "core") return el("div", { className }, ...parts);
      const card = el(
        "button",
        {
          className,
          attrs: {
            type: "button",
            "data-plugin-id": id,
            "aria-label": `Open ${name}`,
            ...(active ? { "aria-current": "true" } : {}),
          },
        },
        ...parts,
      );
      card.addEventListener("click", () => select(id));
      return card;
    }

    /** Everything about a plugin, with its actions: a card in a list, or the head of the details pane. */
    function pluginPanel(
      p: CatalogPlugin | undefined,
      h: HostPlugin | undefined,
      detailed: boolean,
    ): HTMLElement {
      const id = p?.id ?? h!.id;
      const disk = model.diskById().get(id);
      const owner = model.owner(id);
      const offer = model.offer(id);
      const installedVersion = h
        ? (disk?.version ?? h.manifest?.version)
        : undefined;
      const name = h?.manifest?.name ?? p?.name ?? id;
      const card = el("article", {
        className: detailed ? "pm-panel" : "pm-card",
      });
      let heading: HTMLElement;
      if (detailed) heading = el("h2", { text: name });
      else if (h?.origin === "core") heading = el("h3", { text: name });
      else {
        const open = el("button", {
          className: "pm-card-open",
          text: name,
          attrs: {
            type: "button",
            "data-plugin-id": id,
            title: "Show details and README",
          },
        });
        open.addEventListener("click", () => select(id));
        heading = el("h3", {}, open);
      }
      const title = el("div", { className: "pm-card-title" }, heading);
      const meta = el("div", { className: "pm-card-meta" });
      const author = p?.author ?? h?.manifest?.author;
      if (author) meta.append(el("span", { text: `by ${author}` }));
      const shownVersion = installedVersion ?? offer?.version ?? p?.version;
      if (shownVersion) meta.append(el("span", { text: `v${shownVersion}` }));
      if (p?.downloads !== undefined)
        meta.append(
          el("span", {
            text: `↓ ${formatCount(p.downloads)}`,
            attrs: {
              title: `${p.downloads.toLocaleString()} downloads of this plugin's release files on GitHub`,
            },
          }),
        );
      if (p?.license) meta.append(el("span", { text: p.license }));
      if (p?.homepage && !detailed) meta.append(link(p.homepage, "Source"));
      const badges = el("div", { className: "pm-badges" });
      title.append(badges);
      if (detailed) {
        const close = el("button", {
          className: "pm-icon-button pm-detail-close",
          attrs: {
            type: "button",
            "aria-label": "Close details",
            title: "Close details",
          },
        });
        close.innerHTML = CLOSE_ICON;
        close.addEventListener("click", () => select(undefined));
        title.append(close);
      }
      card.append(title, meta);
      const description = p?.description || h?.manifest?.description;
      if (description)
        card.append(el("p", { className: "pm-desc", text: description }));
      if (p?.note) card.append(el("p", { className: "pm-note", text: p.note }));
      const relations = relationsLine({
        id,
        ...mergeRelations(disk?.relations, p, CORE_RELATIONS[id]),
      });
      if (relations) card.append(relations);
      const health = healthLine(testedPackage(p, offer));
      if (health) card.append(health);
      if (h?.status === "error" && h.error && !h.restartRequired)
        card.append(el("p", { className: "pm-error", text: h.error }));
      if (owner === "app-catalog")
        card.append(
          el("p", {
            className: "pm-note",
            text:
              id === model.overview?.selfId
                ? `Installed through the ${APP_CATALOG_NAME}. Update it in Settings → Community plugins.`
                : `Installed through the ${APP_CATALOG_NAME} (github.com/${h!.repository}). Updates and removal go through LearnHarness, so Settings → Community plugins can manage it too.`,
          }),
        );
      else if (!p && h?.origin === "community") {
        const gh = model.overview?.github.find((g) => g.id === id);
        card.append(
          el("p", {
            className: "pm-note",
            text: gh
              ? `Installed from github.com/${gh.repo} (${gh.tag}).`
              : "Not in any registry: installed by hand or from your own folder.",
          }),
        );
      }
      const actions = el("div", { className: "pm-actions" });
      card.append(actions);
      if (detailed) {
        const repo =
          p?.appCatalog?.repository ??
          (p ? repositoryOf(p) : undefined) ??
          model.overview?.github.find((g) => g.id === id)?.repo;
        const home = p?.homepage ?? (repo && `https://github.com/${repo}`);
        const links = el("div", { className: "pm-card-meta pm-links" });
        if (home) links.append(link(home, "Source"));
        if (repo)
          links.append(link(`https://github.com/${repo}/issues`, "Plugin bugs"));
        if (links.childElementCount) card.append(links);
      }
      // Badges and buttons are host widgets; they mount when the card is in the document.
      queueMicrotask(() => {
        if (renderScope?.signal.aborted) return;
        if (p?.beta) badge(badges, "beta", "var(--warning, #d29922)");
        if (p?.appCatalog) badge(badges, APP_CATALOG_NAME);
        if (h?.origin === "core") badge(badges, "Core");
        if (h)
          badge(
            badges,
            h.enabled ? "Enabled" : "Disabled",
            h.enabled ? "var(--success, #3fb950)" : undefined,
          );
        if (disk?.mode === "developer") badge(badges, "source checkout");
        if (model.restartNeeded.has(id))
          badge(badges, "restart needed", "var(--warning, #d29922)");
        const updatable = !!(
          offer &&
          installedVersion &&
          isNewer(offer.version, installedVersion)
        );
        if (updatable)
          badge(badges, `update ${offer!.version}`, "var(--accent, #4493f8)");
        if (h?.origin === "core") {
          return; // managed in Settings → Core plugins
        }
        if (!h) {
          if (offer) {
            const plan = planInstall(model.world(), id);
            const extra = plan.steps.filter(
              (s) => s.id !== id && s.action === "install",
            ).length;
            // The app's installer does not need the manager's own folder layout.
            const blocked =
              !model.overview?.layoutOk &&
              plan.steps.some(
                (s) =>
                  s.action !== "enable" &&
                  model.offer(s.id)?.route !== "app-catalog",
              );
            button(
              actions,
              extra ? `Install (+${extra} required)` : "Install",
              () => install(id),
              "default",
              blocked,
            );
          } else {
            actions.append(
              el("span", {
                className: "pm-note",
                text:
                  p?.unavailable ??
                  (p?.appCatalog
                    ? incompatibleReason(p.appCatalog)
                    : "Not installable."),
              }),
            );
          }
          return;
        }
        if (updatable)
          button(
            actions,
            `Update to ${offer!.version}`,
            () => install(id),
            "default",
          );
        if (h.enabled) button(actions, "Disable", () => disable(id));
        else
          button(
            actions,
            "Enable",
            () => enable(id),
            updatable ? "outline" : "default",
          );
        if (disk?.mode === "managed") {
          // The app keeps no previous version, and swapping its files back would take the plugin from it.
          if (disk.hasPrevious && owner !== "app-catalog")
            button(
              actions,
              `Roll back to ${disk.previousVersion ?? "previous"}`,
              () => rollBack(id),
              "ghost",
            );
          if (id !== model.overview?.selfId)
            button(actions, "Uninstall", () => uninstall(id), "ghost");
        }
      });
      return card;
    }

    function renderDiscover() {
      const o = model.overview;
      if (!o) {
        body.append(
          el("p", {
            className: "pm-empty",
            text: model.loadError ? "" : "Loading…",
          }),
        );
        return;
      }
      const hosts = model.hostById();
      const plugins = o.plugins
        .filter((p) => p.id !== o.selfId || !hosts.has(p.id))
        .filter((p) =>
          matches(p.name, p.id, p.description, p.author, ...(p.tags ?? [])),
        )
        .sort(
          (a, b) =>
            Number(!model.offer(a.id)) - Number(!model.offer(b.id)) ||
            (sort === "popular"
              ? (b.downloads ?? 0) - (a.downloads ?? 0)
              : 0) ||
            a.name.localeCompare(b.name),
        );
      const official = o.registries.find((r) => r.official);
      const sortSelect = el("select", {
        className: "pm-sort",
        attrs: { "aria-label": "Sort plugins" },
      });
      for (const [value, label] of [
        ["popular", "Most downloaded"],
        ["name", "Name"],
      ] as const) {
        const option = el("option", { text: label, attrs: { value } });
        option.selected = sort === value;
        sortSelect.append(option);
      }
      sortSelect.addEventListener("change", () => {
        sort = sortSelect.value === "name" ? "name" : "popular";
        render();
      });
      body.append(
        el(
          "div",
          { className: "pm-row pm-summary-row" },
          el("p", {
            className: "pm-summary",
            text: `${o.plugins.length} plugins (${o.plugins.filter((p) => p.appCatalog).length} in the ${APP_CATALOG_NAME}) and ${o.themes.length} themes${official?.generatedAt ? ` · list built ${ago(official.generatedAt)}` : ""} · checked ${ago(official?.fetchedAt)}`,
          }),
          el("label", { className: "pm-summary" }, "Sort: ", sortSelect),
        ),
      );
      if (!plugins.length)
        body.append(
          el("p", {
            className: "pm-empty",
            text: query
              ? "No plugin matches your search."
              : "The plugin list is empty. Try Refresh.",
          }),
        );
      const grid = el("div", { className: "pm-grid" });
      for (const p of plugins) grid.append(pluginCard(p, hosts.get(p.id)));
      body.append(grid);
    }

    function renderInstalled() {
      const catalog = model.catalogById();
      const community = model.hostPlugins
        .filter((h) => h.origin === "community")
        .filter((h) =>
          matches(h.manifest?.name, h.id, h.manifest?.description),
        );
      const grid = el("div", { className: "pm-grid" });
      for (const h of community) grid.append(pluginCard(catalog.get(h.id), h));
      if (!community.length)
        body.append(
          el("p", {
            className: "pm-empty",
            text: query
              ? "No installed plugin matches."
              : "No community plugins installed yet. Open Discover to add some.",
          }),
        );
      body.append(grid);
      const core = model.hostPlugins.filter((h) => h.origin === "core");
      if (core.length) {
        body.append(
          el("h2", { className: "pm-section", text: "Core plugins" }),
          el("p", {
            className: "pm-summary",
            text: "These come with LearnHarness. Turn them on or off in Settings → Core plugins.",
          }),
        );
        const coreGrid = el("div", { className: "pm-grid" });
        for (const h of core) coreGrid.append(pluginCard(undefined, h));
        body.append(coreGrid);
      }
    }

    function renderProfiles() {
      const actions = el("div", { className: "pm-toolbar-actions" });
      body.append(
        el(
          "div",
          { className: "pm-toolbar" },
          el("p", {
            className: "pm-summary",
            text: "A profile is a set of plugins you switch on together. Switching turns on its plugins, installing any that are missing, and turns your other community plugins off. Plugin data is kept either way.",
          }),
          actions,
        ),
      );
      queueMicrotask(() => {
        if (renderScope?.signal.aborted) return;
        button(actions, "Save current setup…", () => saveCurrentProfile(), "default");
        button(actions, "Import…", () => openImport());
      });

      const world = model.world();
      const shown = profiles().filter((p) => matches(p.name, ...p.plugins.map((x) => x.name ?? x.id)));
      if (!shown.length) {
        body.append(
          el("p", {
            className: "pm-empty",
            text: query
              ? "No profile matches."
              : "No profiles yet. Turn on the plugins you use together, then click Save current setup. Or import one someone shared.",
          }),
        );
        return;
      }
      const grid = el("div", { className: "pm-grid" });
      for (const profile of shown) {
        const plan = planProfile(world, profile, selfId());
        const skipped = new Set(plan.problems.map((p) => p.id));
        const badges = el("div", { className: "pm-badges" });
        const card = el(
          "article",
          { className: "pm-card" },
          el("div", { className: "pm-card-title" }, el("h3", { text: profile.name }), badges),
          el(
            "div",
            { className: "pm-card-meta" },
            el("span", { text: `${profile.plugins.length} plugin${profile.plugins.length === 1 ? "" : "s"}` }),
            el("span", { text: `saved ${ago(profile.updatedAt)}` }),
          ),
        );
        const chips = el("ul", { className: "pm-chips" });
        for (const p of profile.plugins) {
          const name = world.installed.get(p.id)?.name ?? world.catalog.get(p.id)?.name ?? p.name ?? p.id;
          const chip = el("li", {
            className: `pm-chip${skipped.has(p.id) ? " pm-chip-bad" : !world.installed.has(p.id) ? " pm-chip-missing" : ""}`,
            text: name,
          });
          const have = world.installed.get(p.id)?.version;
          chip.title = skipped.has(p.id)
            ? "Not available here"
            : !have
              ? `Not installed yet: switching installs it${p.version ? ` (profile: ${p.version})` : ""}`
              : p.version && isNewer(p.version, have)
                ? `Installed ${have}; the profile has ${p.version}, so switching updates it if it can`
                : `Installed ${have}`;
          chips.append(chip);
        }
        if (profile.plugins.length) card.append(chips);
        if (profile.coreOff.length)
          card.append(
            el("p", {
              className: "pm-note",
              text: `Turns off Core: ${profile.coreOff.map((id) => world.installed.get(id)?.name ?? id).join(", ")}`,
            }),
          );
        if (!plan.noop) {
          const installs = plan.steps.filter((s) => s.action !== "enable").length;
          const enables = plan.steps.length - installs;
          const parts = [
            installs ? `installs ${installs}` : "",
            enables ? `turns on ${enables}` : "",
            plan.disable.length ? `turns off ${plan.disable.length}` : "",
          ].filter(Boolean);
          card.append(el("p", { className: "pm-note", text: `Switching ${parts.join(", ")}.` }));
        }
        const row = el("div", { className: "pm-actions" });
        card.append(row);
        grid.append(card);
        queueMicrotask(() => {
          if (renderScope?.signal.aborted) return;
          if (plan.noop) badge(badges, "Active", "var(--success, #3fb950)");
          else button(row, "Switch", () => switchProfile(profile), "default");
          button(row, "Share", () => shareProfile(profile));
          button(row, "Rename", () => renameProfile(profile), "ghost");
          button(row, "Delete", () => deleteProfile(profile), "ghost");
        });
      }
      body.append(grid);
    }

    function renderUpdates() {
      const updates = model.updates();
      const gh = model.githubUpdates();
      const top = el("div", { className: "pm-row" });
      body.append(top);
      queueMicrotask(() => {
        if (renderScope?.signal.aborted) return;
        if (updates.length > 1)
          button(
            top,
            `Update all (${updates.length})`,
            () => updateAll(),
            "default",
          );
        if (model.overview?.github.length)
          button(top, "Check GitHub installs for updates", () =>
            guard("Checking GitHub…", async () => {
              await ctx.call("check-github");
              setStatus({ kind: "success", text: "Checked." });
            }),
          );
      });
      if (!updates.length && !gh.length)
        body.append(
          el("p", { className: "pm-empty", text: "Everything is up to date." }),
        );
      const grid = el("div", { className: "pm-grid" });
      const hosts = model.hostById();
      for (const { plugin } of updates)
        grid.append(pluginCard(plugin, hosts.get(plugin.id)));
      body.append(grid);
      for (const g of gh) {
        const row = el(
          "div",
          { className: "pm-row" },
          el("span", {
            text: `${g.id}: ${g.version} → ${g.latestVersion} (github.com/${g.repo})`,
          }),
        );
        body.append(row);
        queueMicrotask(
          () =>
            !renderScope?.signal.aborted &&
            button(row, "Update", () => installGitHub(g.repo), "default"),
        );
      }
    }

    function sameThemeAny(t: CatalogTheme) {
      return model.hostThemes.find((h) => sameTheme(h, t));
    }

    function renderThemes() {
      const o = model.overview;
      const themes = (o?.themes ?? []).filter((t) =>
        matches(t.name, t.author, t.mode),
      );
      body.append(
        el("p", {
          className: "pm-summary",
          text: "Themes change LearnHarness's colors. Adding one puts it in Settings → Appearance; applying it reloads the window.",
        }),
      );
      if (!themes.length)
        body.append(
          el("p", {
            className: "pm-empty",
            text: query
              ? "No theme matches."
              : "No themes in the registry yet.",
          }),
        );
      const grid = el("div", { className: "pm-grid" });
      for (const t of themes) {
        const installed = sameThemeAny(t);
        const active = installed && installed.id === model.activeTheme;
        const swatch = el("div", {
          className: "pm-swatch",
          attrs: {
            "aria-hidden": "true",
            style: `background:${t.colors.background};border-color:${t.colors.border}`,
          },
        });
        swatch.append(
          el(
            "div",
            {
              className: "pm-swatch-surface",
              attrs: {
                style: `background:${t.colors.surface};color:${t.colors.text}`,
              },
            },
            el("span", {
              text: "Aa ",
              attrs: { style: `color:${t.colors.bold};font-weight:700` },
            }),
            el("span", {
              text: "text ",
              attrs: { style: `color:${t.colors.text}` },
            }),
            el("span", {
              text: "code",
              attrs: { style: `color:${t.colors.code};font-family:monospace` },
            }),
          ),
        );
        const dots = el("div", { className: "pm-dots" });
        for (const key of [
          "accent",
          "success",
          "warning",
          "error",
          "italic",
          "textMuted",
        ] as const)
          dots.append(
            el("span", { attrs: { style: `background:${t.colors[key]}` } }),
          );
        swatch.append(dots);
        const card = el(
          "article",
          { className: "pm-card" },
          swatch,
          el("div", { className: "pm-card-title" }, el("h3", { text: t.name })),
          el(
            "div",
            { className: "pm-card-meta" },
            el("span", { text: `${t.mode} theme` }),
            t.author && el("span", { text: `by ${t.author}` }),
            t.homepage && link(t.homepage, "Source"),
          ),
        );
        const actions = el("div", { className: "pm-actions" });
        card.append(actions);
        grid.append(card);
        queueMicrotask(() => {
          if (renderScope?.signal.aborted) return;
          if (active) {
            badge(actions, "Active", "var(--success, #3fb950)");
            return;
          }
          button(
            actions,
            installed ? "Apply" : "Add and apply",
            () =>
              installed
                ? guard("Applying…", () => applyTheme(installed.id, t.name))
                : installTheme(t, true),
            "default",
          );
          if (!installed) button(actions, "Add", () => installTheme(t, false));
          else
            button(
              actions,
              "Remove",
              () =>
                guard(`Removing ${t.name}…`, async () => {
                  await host.removeTheme(installed.id);
                  setStatus({ kind: "success", text: `${t.name} removed.` });
                }),
              "ghost",
            );
        });
      }
      body.append(grid);
    }

    function renderSources() {
      const o = model.overview;
      body.append(el("h2", { className: "pm-section", text: "Registries" }));
      const regs = el("div", { className: "pm-stack" });
      for (const r of o?.registries ?? []) {
        const row = el(
          "div",
          { className: "pm-source" },
          el(
            "div",
            {},
            el("strong", { text: r.name }),
          ),
          el(
            "div",
            { className: "pm-card-meta" },
            el("span", { text: r.url }),
            el("span", { text: r.signed ? "signature verified" : "unsigned" }),
            el("span", { text: `${r.plugins} plugins, ${r.themes} themes` }),
            el("span", { text: `checked ${ago(r.fetchedAt)}` }),
          ),
          r.error
            ? el("p", { className: "pm-error", text: r.error })
            : undefined,
        );
        regs.append(row);
        if (!r.official)
          queueMicrotask(
            () =>
              !renderScope?.signal.aborted &&
              button(
                row,
                "Remove",
                () =>
                  guard("Saving…", async () => {
                    const extra = (o?.settings.extraRegistries ?? []).filter(
                      (x) => x.url !== r.url,
                    );
                    await ctx.call("settings", { extraRegistries: extra });
                    setStatus({ kind: "success", text: "Registry removed." });
                  }),
                "ghost",
              ),
          );
      }
      const app = o?.appCatalog;
      if (app) {
        regs.append(
          el(
            "div",
            { className: "pm-source" },
            el("div", {}, el("strong", { text: APP_CATALOG_NAME })),
            el(
              "div",
              { className: "pm-card-meta" },
              el("span", { text: app.url }),
              el("span", { text: "not signed; each release pinned by sha256" }),
              el("span", { text: `${app.plugins} plugins` }),
              el("span", { text: `checked ${ago(app.fetchedAt)}` }),
            ),
            el("p", {
              className: "pm-summary",
              text: model.appInstaller
                ? "The list LearnHarness shows in Settings → Community plugins → Browse. Plugins from it are installed through LearnHarness itself, so they can be updated and removed there too."
                : "The list LearnHarness 0.8.0 and newer shows in Settings → Community plugins → Browse. Your LearnHarness is older, so the Plugin Manager installs these itself.",
            }),
            app.error
              ? el("p", { className: "pm-error", text: app.error })
              : undefined,
            app.skipped.length
              ? el("p", {
                  className: "pm-note",
                  text: `Skipped (invalid entries): ${app.skipped.join("; ")}`,
                })
              : undefined,
            app.clashes.length
              ? el("p", {
                  className: "pm-note",
                  text: `Same id, different plugin (the registry's entry is used): ${app.clashes.join("; ")}`,
                })
              : undefined,
          ),
        );
      }
      body.append(regs);

      const addForm = el("form", { className: "pm-form" });
      const url = el("input", {
        attrs: {
          type: "url",
          placeholder: "https://…/registry.json",
          "aria-label": "Registry address",
          required: "",
        },
      });
      const key = el("input", {
        attrs: {
          type: "text",
          placeholder: "Public key (optional, base64)",
          "aria-label": "Registry public key",
        },
      });
      const addSlot = el("span");
      addForm.append(
        el("label", { text: "Add a registry" }),
        url,
        key,
        addSlot,
      );
      addForm.addEventListener("submit", (e) => e.preventDefault());
      body.append(addForm);

      body.append(
        el("h2", { className: "pm-section", text: "Install from GitHub" }),
        el("p", {
          className: "pm-summary",
          text: "For a plugin that is not in a registry (for example your own): enter its public repository. The latest release's plugin zip is installed and enabled.",
        }),
      );
      const ghForm = el("form", { className: "pm-form" });
      const repo = el("input", {
        attrs: {
          type: "text",
          placeholder: "owner/repository",
          "aria-label": "GitHub repository",
        },
      });
      const ghSlot = el("span");
      ghForm.append(repo, ghSlot);
      ghForm.addEventListener("submit", (e) => {
        e.preventDefault();
        if (repo.value.trim()) void installGitHub(repo.value.trim());
      });
      body.append(ghForm);

      if (o?.kept.length) {
        body.append(
          el("h2", { className: "pm-section", text: "Kept data" }),
          el("p", {
            className: "pm-summary",
            text: "Settings and records of uninstalled plugins. They come back when you reinstall the plugin.",
          }),
        );
        for (const id of o.kept) {
          const row = el(
            "div",
            { className: "pm-row" },
            el("span", { text: model.catalogById().get(id)?.name ?? id }),
          );
          body.append(row);
          queueMicrotask(
            () =>
              !renderScope?.signal.aborted &&
              button(
                row,
                "Delete",
                () =>
                  guard("Deleting…", async () => {
                    const answer = await choose(
                      `Delete ${id}'s data?`,
                      ["This cannot be undone."],
                      [
                        {
                          label: "Delete",
                          value: "yes",
                          variant: "destructive",
                        },
                        { label: "Cancel", value: "no" },
                      ],
                    );
                    if (answer !== "yes") return setStatus(undefined);
                    await ctx.call("forget-data", { id });
                    setStatus({ kind: "success", text: "Deleted." });
                  }),
                "ghost",
              ),
          );
        }
      }
      body.append(
        el("p", {
          className: "pm-summary pm-path",
          text: `Plugins folder: ${o?.pluginsDirectory ?? "unknown"} · Plugin Manager ${o?.selfVersion ?? ""}`,
        }),
      );

      queueMicrotask(() => {
        if (renderScope?.signal.aborted) return;
        button(
          addSlot,
          "Add",
          () =>
            guard("Checking the registry…", async () => {
              if (!url.value.trim())
                throw new Error("Enter the registry's https:// address.");
              const extra = [
                ...(o?.settings.extraRegistries ?? []),
                {
                  url: url.value.trim(),
                  ...(key.value.trim() ? { publicKey: key.value.trim() } : {}),
                },
              ];
              await ctx.call("settings", { extraRegistries: extra });
              await model.load(true);
              setStatus({ kind: "success", text: "Registry added." });
            }),
          "default",
        );
        button(
          ghSlot,
          "Install",
          () => repo.value.trim() && installGitHub(repo.value.trim()),
          "default",
        );
      });
    }

    /** The details pane: rebuilt on every render, except the README, which loads once per plugin. */
    function renderDetail() {
      detail.hidden = !selected;
      detailHead.replaceChildren();
      if (readmeFor !== selected) {
        readmeScope?.abort();
        readmeBox.replaceChildren();
        readmeFor = selected;
        detail.scrollTop = 0;
        if (selected) {
          readmeScope = new AbortController();
          void showReadme(selected, readmeScope.signal);
        }
      }
      if (!selected) return;
      const p = model.catalogById().get(selected);
      const h = model.hostById().get(selected);
      detail.setAttribute(
        "aria-label",
        `Details for ${h?.manifest?.name ?? p?.name ?? selected}`,
      );
      detailHead.append(pluginPanel(p, h, true));
    }

    async function showReadme(id: string, scope: AbortSignal) {
      readmeBox.replaceChildren(
        el("p", {
          className: "pm-note",
          text: "Loading README…",
          attrs: { role: "status" },
        }),
      );
      let readme: Readme | null;
      try {
        readme = await loadReadme(id);
      } catch (error) {
        if (scope.aborted) return;
        const row = el("div", { className: "pm-row" });
        readmeBox.replaceChildren(
          el("p", {
            className: "pm-note",
            text: `Could not load the README: ${errorText(error)}`,
            attrs: { role: "alert" },
          }),
          row,
        );
        ctx.ui.mountButton(
          row,
          {
            label: "Retry README",
            variant: "outline",
            size: "sm",
            onClick: () => {
              readmeFor = undefined;
              render();
            },
          },
          { signal: scope },
        );
        return;
      }
      if (scope.aborted) return;
      if (!readme) {
        readmeBox.replaceChildren(
          el("p", {
            className: "pm-note",
            text: "This plugin has no README. See its source for details.",
          }),
        );
        return;
      }
      const doc = el("div", { className: "pm-readme-doc" });
      readmeBox.replaceChildren(doc);
      for (const part of splitReadme(readme.markdown, readme.source)) {
        if (part.kind === "markdown") {
          const text = el("div", { className: "pm-readme-text" });
          doc.append(text);
          ctx.ui.mountMarkdown(text, { text: part.text }, { signal: scope });
          continue;
        }
        const row = el("p", {
          className: `pm-readme-images${part.center ? " pm-readme-center" : ""}`,
        });
        for (const image of part.images) row.append(readmeImage(image), " ");
        doc.append(row);
      }
      readmeBox.append(
        el(
          "p",
          { className: "pm-note pm-readme-source" },
          readme.source
            ? link(readmePage(readme.source), "README source")
            : "README from the plugin's folder on this computer.",
        ),
      );
    }

    function render() {
      renderScope?.abort();
      renderScope = new AbortController();
      // Details close when their plugin is gone, or on a tab without plugin cards.
      if (
        selected &&
        !(
          DETAIL_TABS.has(tab) &&
          (model.catalogById().has(selected) || model.hostById().has(selected))
        )
      )
        selected = undefined;
      root.classList.toggle("pm-split", !!selected);
      renderTabs();
      renderStatus();
      body.replaceChildren();
      if (tab === "discover") renderDiscover();
      else if (tab === "installed") renderInstalled();
      else if (tab === "profiles") renderProfiles();
      else if (tab === "updates") renderUpdates();
      else if (tab === "themes") renderThemes();
      else renderSources();
      renderDetail();
    }

    const unsubscribe = model.subscribe(render);
    render();
    void model.load();
    const timer = setInterval(
      () => {
        if (model.overview?.settings.autoRefresh) void model.load();
      },
      60 * 60 * 1000,
    );
    return () => {
      unsubscribe();
      clearInterval(timer);
      renderScope?.abort();
    };
  }
}

/** An image of a README image row; its alt text when it is not shown or fails to load. */
function readmeImage(image: ReadmeImage): Node {
  const alt = () =>
    image.alt
      ? el("span", { className: "pm-readme-alt", text: image.alt })
      : document.createTextNode("");
  let node: Node = alt();
  if (image.src) {
    const img = el("img", {
      attrs: {
        alt: image.alt,
        loading: "lazy",
        decoding: "async",
        referrerpolicy: "no-referrer",
      },
    });
    if (image.width) img.width = image.width;
    img.addEventListener("error", () => img.replaceWith(alt()), { once: true });
    img.src = image.src;
    node = img;
  }
  if (!image.href) return node;
  const a = link(image.href, "");
  a.append(node);
  return a;
}

/** The registry entry when the version offered is the registry's own package, whose load test the entry carries. */
function testedPackage(
  p: CatalogPlugin | undefined,
  offer: Offer | undefined,
): CatalogPlugin | undefined {
  return p && (!offer || offer.version === p.version) ? p : undefined;
}

/** A warning when this exact package did not start in the registry's automatic load test; nothing otherwise. */
function healthLine(p: CatalogPlugin | undefined): HTMLElement | undefined {
  const h = p?.health;
  if (h?.status !== "error") return undefined;
  const line = el("p", {
    className: "pm-health",
    text: `✗ Did not start in our test on LearnHarness ${h.app}`,
  });
  line.title = `Automatic load test, ${new Date(h.checked).toLocaleDateString()}${h.detail ? `\n${h.detail}` : ""}`;
  return line;
}

/** 950 → "950", 1234 → "1.2k", 25300 → "25k", 1200000 → "1.2M". */
export function formatCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000)
    return `${n < 10_000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") : Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

function sameTheme(
  h: { name: string; colors: Record<string, string> },
  t: RegistryTheme,
): boolean {
  if (h.name.trim().toLowerCase() === t.name.trim().toLowerCase()) return true;
  return Object.entries(t.colors).every(
    ([k, v]) => h.colors[k]?.toLowerCase() === v.toLowerCase(),
  );
}
