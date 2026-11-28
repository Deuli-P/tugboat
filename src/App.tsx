import { useEffect, useState } from "react";
import { Sidebar } from "./components/Sidebar";
import { TabBar } from "./components/TabBar";
import { SplitContainer } from "./components/SplitContainer";
import { ConfigEditor } from "./components/ConfigEditor";
import { ButtonEditor } from "./components/ButtonEditor";
import { CommandPalette } from "./components/CommandPalette";
import { SettingsModal } from "./components/SettingsModal";
import { useTabs } from "./state/tabs";
import { useButtons } from "./state/buttons";
import { useUI } from "./state/ui";
import { applyTheme } from "./lib/theme";
import { matchAppShortcut } from "./lib/platform";
import { maybeStartTourOnBoot } from "./lib/tour";
import { hydrateSession, installSessionAutosave } from "./lib/session";
import "./App.css";

function App() {
  const tabs = useTabs((s) => s.tabs);
  const activeTabId = useTabs((s) => s.activeTabId);
  const addTab = useTabs((s) => s.addTab);
  const closeTab = useTabs((s) => s.closeTab);
  const splitPane = useTabs((s) => s.splitPane);
  const closePane = useTabs((s) => s.closePane);
  const hydrate = useButtons((s) => s.hydrate);
  const editorOpen = useButtons((s) => s.editorOpen);
  const closeEditor = useButtons((s) => s.closeEditor);
  const sidebarCollapsed = useUI((s) => s.sidebarCollapsed);
  const themeMode = useUI((s) => s.themeMode);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    hydrate();
    hydrateSession().finally(() => {
      installSessionAutosave();
      maybeStartTourOnBoot();
    });
  }, [hydrate]);

  useEffect(() => {
    const cleanup = applyTheme(themeMode);
    return cleanup;
  }, [themeMode]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const action = matchAppShortcut(e);
      if (!action) return;

      const state = useTabs.getState();
      const tab = state.tabs.find((t) => t.id === state.activeTabId);
      if (!tab) return;

      e.preventDefault();
      switch (action) {
        case "palette":
          setPaletteOpen(true);
          break;
        case "new-tab":
          addTab();
          break;
        case "close-pane":
          closePane(tab.id, tab.activeLeafId);
          break;
        case "split-h":
          splitPane(tab.id, tab.activeLeafId, "h");
          break;
        case "split-v":
          splitPane(tab.id, tab.activeLeafId, "v");
          break;
        case "close-tab":
          closeTab(tab.id);
          break;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [addTab, closeTab, splitPane, closePane]);

  return (
    <div className={`app ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
      {!sidebarCollapsed && <Sidebar />}
      <div className="main">
        <TabBar />
        <div className="tab-content">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`tab-panel ${tab.id === activeTabId ? "active" : ""}`}
              aria-hidden={tab.id !== activeTabId}
            >
              <SplitContainer tab={tab} node={tab.root} />
            </div>
          ))}
        </div>
      </div>
      <ConfigEditor open={editorOpen} onClose={closeEditor} />
      <ButtonEditor />
      <SettingsModal />
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
      />
    </div>
  );
}

export default App;
