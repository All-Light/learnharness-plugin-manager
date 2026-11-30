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
  async plugins(): Promise<HostPlugin[]> {
    return (await json<{ plugins: HostPlugin[] }>("/api/plugins")).plugins;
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
