// Détection de plateforme côté front. La WebView (WKWebView sur macOS,
// WebView2 sur Windows, WebKitGTK sur Linux) expose un userAgent fiable,
// suffisant pour adapter raccourcis et libellés sans plugin supplémentaire.

const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";

export const isMac = /Macintosh|Mac OS X/i.test(ua);
export const isWindows = /Windows/i.test(ua);

/**
 * Modificateur "app" :
 * - macOS : ⌘ seul (Ctrl reste libre pour le shell : Ctrl+D, Ctrl+W…)
 * - Windows/Linux : Ctrl+Shift (convention Windows Terminal / GNOME Terminal),
 *   pour ne jamais voler Ctrl+C, Ctrl+D, Ctrl+W, Ctrl+K… au shell.
 */
export function hasAppModifier(e: KeyboardEvent): boolean {
  if (isMac) return e.metaKey && !e.ctrlKey;
  return e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey;
}

/** Modificateur pour les actions dans un champ texte / modal (pas de conflit shell). */
export function hasSaveModifier(e: { metaKey: boolean; ctrlKey: boolean }): boolean {
  return isMac ? e.metaKey : e.ctrlKey;
}

/** Libellé d'un raccourci "app" : `shortcut("K")` → "⌘K" ou "Ctrl+Shift+K". */
export function shortcut(key: string, opts: { shift?: boolean } = {}): string {
  if (isMac) return `⌘${opts.shift ? "⇧" : ""}${key}`;
  return `Ctrl+Shift+${key}`;
}

/** Libellé d'un raccourci de modal (sauvegarde, validation). */
export function saveShortcut(key: string): string {
  return isMac ? `⌘${key}` : `Ctrl+${key}`;
}

export const fileManagerName = isMac
  ? "Finder"
  : isWindows
    ? "l'Explorateur"
    : "le gestionnaire de fichiers";

export type AppAction =
  | "palette"
  | "new-tab"
  | "close-pane"
  | "close-tab"
  | "split-h"
  | "split-v";

/**
 * Raccourcis globaux de l'app.
 * - macOS   : ⌘K, ⌘T, ⌘W, ⌘Q, ⌘D, ⌘⇧D
 * - Windows : Ctrl+Shift+K/T/W/Q/D, Ctrl+Shift+E (split vertical)
 */
export function matchAppShortcut(e: KeyboardEvent): AppAction | null {
  if (!hasAppModifier(e)) return null;
  const key = e.key.toLowerCase();
  if (isMac) {
    if (key === "d") return e.shiftKey ? "split-v" : "split-h";
    if (e.shiftKey) return null;
    if (key === "k") return "palette";
    if (key === "t") return "new-tab";
    if (key === "w") return "close-pane";
    if (key === "q") return "close-tab";
    return null;
  }
  switch (key) {
    case "k":
      return "palette";
    case "t":
      return "new-tab";
    case "w":
      return "close-pane";
    case "q":
      return "close-tab";
    case "d":
      return "split-h";
    case "e":
      return "split-v";
    default:
      return null;
  }
}

export const SHORTCUT_LABELS: Record<AppAction, string> = {
  palette: shortcut("K"),
  "new-tab": shortcut("T"),
  "close-pane": shortcut("W"),
  "close-tab": shortcut("Q"),
  "split-h": shortcut("D"),
  "split-v": isMac ? shortcut("D", { shift: true }) : shortcut("E"),
};
