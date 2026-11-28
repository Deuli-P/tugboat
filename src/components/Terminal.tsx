import { useEffect, useRef, useState } from "react";
import { Terminal as XTerm, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon, type ISearchResultChangeEvent } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl, openPath, revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  readText as readClipboardText,
  writeText as writeClipboardText,
} from "@tauri-apps/plugin-clipboard-manager";
import { useTabs } from "../state/tabs";
import { useUI } from "../state/ui";
import { usePtyStatus } from "../state/ptyStatus";
import { useTerminalActions } from "../state/terminalActions";
import { hasAppModifier, matchAppShortcut } from "../lib/platform";
import "@xterm/xterm/css/xterm.css";
import "./Terminal.css";

// Désactive localement (côté xterm.js uniquement, rien n'est envoyé au shell)
// les modes DEC laissés allumés par un programme qui a planté/été tué sans
// nettoyer (mouse tracking, bracketed paste) — sinon plus aucune sélection
// souris locale n'est possible tant que xterm.js croit qu'une appli lit les
// événements souris.
const RESET_MODES_SEQUENCE =
  "\x1b[?1000l\x1b[?1001l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?2004l";

const SEARCH_DECORATIONS = {
  matchBackground: "rgba(224, 175, 104, 0.35)",
  matchBorder: "#e0af68",
  matchOverviewRuler: "#e0af68",
  activeMatchBackground: "rgba(122, 162, 247, 0.45)",
  activeMatchBorder: "#7aa2f7",
  activeMatchColorOverviewRuler: "#7aa2f7",
};

function resolveThemeMode(mode: "light" | "dark" | "system"): "light" | "dark" {
  if (mode === "system") {
    return window.matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";
  }
  return mode;
}

function readCssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  return v || fallback;
}

function buildXtermTheme(resolved: "light" | "dark"): ITheme {
  if (resolved === "light") {
    return {
      background: readCssVar("--terminal-bg", "#ffffff"),
      foreground: readCssVar("--text", "#1a1b26"),
      cursor: readCssVar("--text", "#1a1b26"),
      black: "#0f0f14",
      red: "#c14a4a",
      green: "#4c8a3f",
      yellow: "#a67e00",
      blue: "#3b7dd8",
      magenta: "#8a5cf6",
      cyan: "#137a89",
      white: "#3d3d3d",
      brightBlack: "#5a5a5a",
      brightRed: "#c14a4a",
      brightGreen: "#4c8a3f",
      brightYellow: "#a67e00",
      brightBlue: "#3b7dd8",
      brightMagenta: "#8a5cf6",
      brightCyan: "#137a89",
      brightWhite: "#1a1b26",
      selectionBackground: "rgba(59, 125, 216, 0.30)",
      selectionInactiveBackground: "rgba(59, 125, 216, 0.15)",
    };
  }
  return {
    background: readCssVar("--terminal-bg", "#1a1b26"),
    foreground: readCssVar("--text", "#c0caf5"),
    cursor: readCssVar("--text", "#c0caf5"),
    black: "#15161e",
    red: "#f7768e",
    green: "#9ece6a",
    yellow: "#e0af68",
    blue: "#7aa2f7",
    magenta: "#bb9af7",
    cyan: "#7dcfff",
    white: "#a9b1d6",
    brightBlack: "#414868",
    brightRed: "#f7768e",
    brightGreen: "#9ece6a",
    brightYellow: "#e0af68",
    brightBlue: "#7aa2f7",
    brightMagenta: "#bb9af7",
    brightCyan: "#7dcfff",
    brightWhite: "#c0caf5",
    selectionBackground: "rgba(122, 162, 247, 0.35)",
    selectionInactiveBackground: "rgba(122, 162, 247, 0.18)",
  };
}

// Extensions qu'on refuse d'ouvrir directement depuis un lien cliqué dans la
// sortie du terminal : un `cat` d'un fichier piégé ou un serveur SSH
// compromis pourrait sinon faire exécuter un binaire/script en un clic
// (surtout sur Windows où "ouvrir" un .bat/.exe = l'exécuter). On se contente
// alors de révéler le fichier dans le gestionnaire de fichiers.
const EXECUTABLE_EXT =
  /\.(exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|msi|msp|scr|pif|cpl|hta|lnk|reg|jar|app|command|sh|bash|zsh|scpt|workflow|pkg|dmg)$/i;

async function openLocalPath(path: string) {
  if (EXECUTABLE_EXT.test(path)) {
    await revealItemInDir(path);
    return;
  }
  try {
    await openPath(path);
  } catch {
    await revealItemInDir(path);
  }
}

async function handleLinkClick(uri: string) {
  try {
    // Seuls les schémas web sont ouverts dans le navigateur. Tout autre
    // schéma (ms-msdt:, search-ms:, vscode:, …) est ignoré : ce sont des
    // vecteurs classiques d'exécution via les protocol handlers de l'OS.
    if (/^https?:\/\//i.test(uri)) {
      await openUrl(uri);
      return;
    }
    if (uri.startsWith("file://")) {
      // file:///C:/foo → C:/foo sur Windows
      const path = decodeURIComponent(uri.replace(/^file:\/\//, "")).replace(
        /^\/([a-zA-Z]:)/,
        "$1",
      );
      await openLocalPath(path);
      return;
    }
    if (uri.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(uri)) {
      await openLocalPath(uri);
      return;
    }
    console.warn("Lien ignoré (schéma non autorisé) :", uri);
  } catch (err) {
    console.error("Failed to open link:", uri, err);
  }
}

type Props = {
  ptyId: string;
  command?: string;
  args?: string[];
  cwd?: string | null;
  waiting?: string | null;
  onFocus?: () => void;
};

const EMPTY_ARGS: string[] = [];

export function Terminal({
  ptyId,
  command = "",
  args = EMPTY_ARGS,
  cwd = null,
  waiting = null,
  onFocus,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const spawnArgsRef = useRef({ command, args, cwd });
  spawnArgsRef.current = { command, args, cwd };
  const fitRef = useRef<FitAddon | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const frozenScrollRef = useRef<number | null>(null);
  const activeTabId = useTabs((s) => s.activeTabId);
  const themeMode = useUI((s) => s.themeMode);

  const [searchOpen, setSearchOpen] = useState(false);
  const searchOpenRef = useRef(false);
  searchOpenRef.current = searchOpen;
  const [searchQuery, setSearchQuery] = useState("");
  const searchQueryRef = useRef("");
  searchQueryRef.current = searchQuery;
  const [searchResult, setSearchResult] = useState<ISearchResultChangeEvent | null>(null);

  const resetTerminalModes = () => {
    termRef.current?.write(RESET_MODES_SEQUENCE);
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery("");
    setSearchResult(null);
    searchAddonRef.current?.clearDecorations();
    termRef.current?.focus();
  };

  const runSearch = (direction: "next" | "prev") => {
    const addon = searchAddonRef.current;
    const term = searchQueryRef.current;
    if (!addon || !term) return;
    if (direction === "next") {
      addon.findNext(term, { decorations: SEARCH_DECORATIONS, incremental: false });
    } else {
      addon.findPrevious(term, { decorations: SEARCH_DECORATIONS });
    }
  };

  useEffect(() => {
    if (waiting) return;
    const container = containerRef.current;
    if (!container) return;

    const initialResolved = resolveThemeMode(themeMode);
    const term = new XTerm({
      fontFamily:
        '"JetBrainsMono Nerd Font Mono", Menlo, "SF Mono", Monaco, Consolas, "Liberation Mono", monospace',
      fontSize: 13,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 5000,
      macOptionIsMeta: false,
      macOptionClickForcesSelection: true,
      theme: buildXtermTheme(initialResolved),
    });

    term.attachCustomKeyEventHandler((event) => {
      // Shift+Enter → newline dans le prompt (ne pas soumettre)
      if (
        event.key === "Enter" &&
        event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        if (event.type === "keydown") {
          invoke("pty_write", { id: ptyId, data: "\x1b\r" }).catch(() => {});
        }
        return false;
      }

      // ⌘C (macOS) / Ctrl+Shift+C (Windows) → copie la sélection (jamais SIGINT)
      if (hasAppModifier(event) && event.key.toLowerCase() === "c") {
        if (event.type === "keydown") {
          const selection = term.getSelection();
          if (selection) {
            writeClipboardText(selection).catch(() => {});
          }
        }
        return false;
      }

      // ⌘V / Ctrl+Shift+V → paste dans le PTY (clipboard natif, pas de popup WebView)
      if (hasAppModifier(event) && event.key.toLowerCase() === "v") {
        if (event.type === "keydown") {
          readClipboardText()
            .then((text) => {
              if (text) {
                term.paste(text);
              }
            })
            .catch(() => {});
        }
        return false;
      }

      // ⌘A / Ctrl+Shift+A → select all dans le terminal
      if (hasAppModifier(event) && event.key.toLowerCase() === "a") {
        if (event.type === "keydown") {
          term.selectAll();
        }
        return false;
      }

      // ⌘F / Ctrl+Shift+F → ouvre la barre de recherche
      if (hasAppModifier(event) && event.key.toLowerCase() === "f") {
        if (event.type === "keydown") {
          setSearchOpen(true);
          requestAnimationFrame(() => searchInputRef.current?.focus());
        }
        return false;
      }

      // Raccourcis globaux de l'app (onglets, splits, palette) : on ne les
      // transmet pas au PTY — ils sont gérés par le listener window d'App.
      if (matchAppShortcut(event)) {
        return false;
      }

      // Escape → ferme la recherche si elle est ouverte (sinon laisse passer au shell)
      if (event.key === "Escape" && searchOpenRef.current) {
        if (event.type === "keydown") {
          closeSearch();
        }
        return false;
      }

      return true;
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(
      new WebLinksAddon((_evt, uri) => {
        void handleLinkClick(uri);
      }),
    );
    const searchAddon = new SearchAddon();
    term.loadAddon(searchAddon);
    const searchResultSub = searchAddon.onDidChangeResults((res) => {
      setSearchResult(res);
    });
    searchAddonRef.current = searchAddon;
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";

    // Fige le scroll pendant une sélection en cours pour que l'arrivée de
    // nouvelles données (ex: logs de `supabase start`) ne fasse pas défiler
    // le texte sous la souris en plein glisser-sélectionner.
    const selectionSub = term.onSelectionChange(() => {
      if (term.hasSelection()) {
        if (frozenScrollRef.current === null) {
          frozenScrollRef.current = term.buffer.active.viewportY;
        }
      } else if (frozenScrollRef.current !== null) {
        frozenScrollRef.current = null;
        term.scrollToBottom();
      }
    });

    term.open(container);
    if (term.textarea) {
      term.textarea.setAttribute("autocomplete", "off");
      term.textarea.setAttribute("autocorrect", "off");
      term.textarea.setAttribute("autocapitalize", "off");
      term.textarea.setAttribute("data-form-type", "other");
    }
    fitRef.current = fitAddon;
    termRef.current = term;
    useTerminalActions.getState().register(ptyId, resetTerminalModes);
    try {
      fitAddon.fit();
    } catch {
      // ignore
    }

    const { cols, rows } = term;
    const { command: cmd, args: cmdArgs, cwd: cmdCwd } = spawnArgsRef.current;

    let spawned = false;
    invoke("pty_spawn", {
      id: ptyId,
      command: cmd,
      args: cmdArgs,
      cwd: cmdCwd,
      cols,
      rows,
    })
      .then(() => {
        spawned = true;
        usePtyStatus.getState().setRunning(ptyId);
      })
      .catch((err) => {
        term.write(`\r\n\x1b[31mFailed to spawn PTY: ${err}\x1b[0m\r\n`);
      });

    const unlistenDataPromise = listen<string>(
      `pty:data:${ptyId}`,
      (evt) => {
        term.write(evt.payload, () => {
          if (frozenScrollRef.current !== null) {
            term.scrollToLine(frozenScrollRef.current);
          }
        });
      },
    );

    const unlistenClosePromise = listen(`pty:close:${ptyId}`, () => {
      term.write("\r\n\x1b[90m[process exited]\x1b[0m\r\n");
      usePtyStatus.getState().setExited(ptyId);
    });

    const dataSub = term.onData((data) => {
      invoke("pty_write", { id: ptyId, data }).catch(() => {});
    });

    const resizeSub = term.onResize(({ cols, rows }) => {
      invoke("pty_resize", { id: ptyId, cols, rows }).catch(() => {});
    });

    let fitRaf = 0;
    const scheduleFit = () => {
      if (fitRaf) cancelAnimationFrame(fitRaf);
      fitRaf = requestAnimationFrame(() => {
        fitRaf = 0;
        try {
          fitAddon.fit();
        } catch {
          // ignore
        }
      });
    };

    const ro = new ResizeObserver(() => scheduleFit());
    ro.observe(container);

    const onWinResize = () => scheduleFit();
    window.addEventListener("resize", onWinResize);

    const handleClick = () => onFocusRef.current?.();
    container.addEventListener("mousedown", handleClick);

    return () => {
      container.removeEventListener("mousedown", handleClick);
      window.removeEventListener("resize", onWinResize);
      if (fitRaf) cancelAnimationFrame(fitRaf);
      ro.disconnect();
      dataSub.dispose();
      resizeSub.dispose();
      searchResultSub.dispose();
      selectionSub.dispose();
      frozenScrollRef.current = null;
      unlistenDataPromise.then((fn) => fn());
      unlistenClosePromise.then((fn) => fn());
      if (spawned) {
        invoke("pty_kill", { id: ptyId }).catch(() => {});
      }
      usePtyStatus.getState().clear(ptyId);
      useTerminalActions.getState().unregister(ptyId);
      fitRef.current = null;
      termRef.current = null;
      searchAddonRef.current = null;
      term.dispose();
    };
  }, [ptyId, waiting]);

  useEffect(() => {
    if (!termRef.current || !fitRef.current) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        try {
          fitRef.current?.fit();
        } catch {
          // ignore
        }
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [activeTabId]);

  useEffect(() => {
    if (!termRef.current) return;
    const apply = () => {
      if (!termRef.current) return;
      const resolved = resolveThemeMode(themeMode);
      termRef.current.options.theme = buildXtermTheme(resolved);
    };
    apply();
    if (themeMode !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themeMode]);

  useEffect(() => {
    const addon = searchAddonRef.current;
    if (!addon) return;
    if (!searchQuery) {
      addon.clearDecorations();
      setSearchResult(null);
      return;
    }
    addon.findNext(searchQuery, {
      decorations: SEARCH_DECORATIONS,
      incremental: true,
    });
  }, [searchQuery]);

  return (
    <div className="terminal-wrap">
      <div ref={containerRef} className="terminal-container" />
      {waiting && (
        <div className="terminal-waiting" onMouseDown={() => onFocusRef.current?.()}>
          <div className="waiting-badge">
            <span className="waiting-spinner">◐</span>
            <span className="waiting-text">{waiting}</span>
          </div>
        </div>
      )}
      {searchOpen && (
        <div className="terminal-search-bar">
          <input
            ref={searchInputRef}
            className="terminal-search-input"
            type="text"
            placeholder="Rechercher…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                runSearch(e.shiftKey ? "prev" : "next");
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              }
            }}
          />
          <span className="terminal-search-count">
            {searchQuery
              ? searchResult && searchResult.resultCount > 0
                ? `${searchResult.resultIndex + 1}/${searchResult.resultCount}`
                : "0/0"
              : ""}
          </span>
          <button
            type="button"
            className="terminal-search-btn"
            title="Précédent (Shift+Entrée)"
            onClick={() => runSearch("prev")}
          >
            ↑
          </button>
          <button
            type="button"
            className="terminal-search-btn"
            title="Suivant (Entrée)"
            onClick={() => runSearch("next")}
          >
            ↓
          </button>
          <button
            type="button"
            className="terminal-search-btn"
            title="Fermer (Échap)"
            onClick={closeSearch}
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
}
