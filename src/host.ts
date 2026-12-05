/**
 * LearnHarness's own same-origin endpoints, used exactly as its Settings →
 * Community plugins and Appearance pages use them, so installing ends with
 * the plugin refreshed and enabled instead of "now go to Settings".
 * If a future app version changes them, every caller falls back to telling
 * the user where to click.
 */
import type { ThemeColors } from "./shared/registry.ts";

export interface HostPlugin {
  id: string;
  origin: "core" | "community";
  manifest?: { id: string; name: string; version: string; minAppVersion: string; description?: string; author?: string };
  enabled: boolean;
  status: "disabled" | "active" | "error";
  error?: string;
  /** Identifies the build on disk (LearnHarness 0.8.0+). */
  revision?: string;
  /** Set by LearnHarness 0.8.0+ when this build was installed through its catalog: owner/name on GitHub. */
  repository?: string;
  /** The app will not enable this build before a restart (LearnHarness 0.8.0+). */
  restartRequired?: boolean;
}
/** One row of the app's own catalog view (GET /api/plugin-catalog, LearnHarness 0.8.0+). */
interface CatalogOffer {
  listing: { id: string; name: string; repository: string };
  release: { version: string; sha256: string } | null;
  action: "Install" | "Update" | null;
  uninstallable: boolean;
}
export interface HostTheme {
  id: string;
  name: string;
  mode: "dark" | "light";
  colors: ThemeColors;
  builtin: boolean;
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    credentials: "same-origin",
    headers: { "content-type": "application/json", ...init?.headers },
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body?.error ?? `LearnHarness answered ${response.status} for ${url}`);
  return body as T;
}

export const host = {
  /** `catalog`: this LearnHarness has the community catalog (0.8.0+), so its installer can be used. */
  async plugins(): Promise<{ plugins: HostPlugin[]; catalog: boolean }> {
    const body = await json<{ plugins: HostPlugin[]; communityEnabled?: boolean }>("/api/plugins");
    return { plugins: body.plugins, catalog: typeof body.communityEnabled === "boolean" };
  },
  /**
   * Install or update a plugin with the app's own catalog installer, exactly as
   * Settings → Community plugins → Browse does. The app downloads the release
   * zip, checks it against the catalog and records that it owns the build.
   * A new install is left off; an update needs a restart before it can be enabled.
   * Returns undefined when the app does not offer this right now (`offered`
   * says what it offers instead), so the caller can fall back.
   */
  async catalogInstall(
    id: string,
    action: "Install" | "Update",
  ): Promise<{ restartRequired: boolean; version: string } | { offered: "Install" | "Update" | null }> {
    const { offers } = await json<{ offers: CatalogOffer[] }>("/api/plugin-catalog");
    const offer = offers.find((o) => o.listing.id === id);
    if (!offer?.release || offer.action !== action) return { offered: offer?.release ? offer.action : null };
    const result = await json<{ restartRequired: boolean }>(`/api/plugin-catalog/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify({ action, sha256: offer.release.sha256 }),
    });
    return { restartRequired: result.restartRequired === true, version: offer.release.version };
  },
  /** Remove a catalog-installed build through the app (it keeps the plugin's data in place). */
  async catalogUninstall(plugin: HostPlugin): Promise<void> {
    if (!plugin.repository || !plugin.revision) throw new Error(`${plugin.id} was not installed through the LearnHarness catalog.`);
    await json(`/api/plugin-catalog/${encodeURIComponent(plugin.id)}`, {
      method: "DELETE",
      body: JSON.stringify({ repository: plugin.repository, revision: plugin.revision }),
    });
  },
  async refresh(): Promise<HostPlugin[]> {
    return (await json<{ plugins: HostPlugin[] }>("/api/plugins", { method: "POST", body: JSON.stringify({ action: "refresh" }) }))
      .plugins;
  },
  async setEnabled(id: string, enabled: boolean): Promise<HostPlugin[]> {
    return (
      await json<{ plugins: HostPlugin[] }>(`/api/plugins/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ enabled }),
      })
    ).plugins;
  },
  async themes(): Promise<HostTheme[]> {
    return (await json<{ themes: HostTheme[] }>("/api/themes")).themes;
  },
  async addTheme(theme: { name: string; mode: string; colors: ThemeColors }): Promise<HostTheme> {
    return (await json<{ theme: HostTheme }>("/api/themes", { method: "POST", body: JSON.stringify(theme) })).theme;
  },
  async removeTheme(id: string): Promise<void> {
    await json(`/api/themes/${encodeURIComponent(id)}`, { method: "DELETE" });
  },
  async activeTheme(): Promise<string> {
    const body = await json<{ settings: { appearance?: { theme?: string } } | null }>("/api/settings");
    return body.settings?.appearance?.theme ?? "default";
  },
  async applyTheme(id: string): Promise<void> {
    const body = await json<{ settings: { appearance?: Record<string, unknown> } | null }>("/api/settings");
    await json("/api/settings/appearance", {
      method: "PUT",
      body: JSON.stringify({ ...(body.settings?.appearance ?? {}), theme: id }),
    });
  },
};

/** The app version, when the desktop app reports it in its user agent. */
export function appVersion(): string | undefined {
  return /learnharness\/(\d+\.\d+\.\d+)/i.exec(navigator.userAgent)?.[1];
}
