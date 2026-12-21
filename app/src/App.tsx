import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { VisibleApps } from "@/types";
import { useSettingsQuery } from "@/lib/query";
import type { AppId } from "@/lib/api";
import { useUsageCacheBridge } from "@/hooks/useUsageCacheBridge";
import { useTrayNavigation } from "@/hooks/useTrayNavigation";
import { useWindowResizeEdges } from "@/hooks/useWindowResizeEdges";
import { isTextEditableTarget } from "@/utils/domUtils";
import { isLinux, isMac, isWindows } from "@/lib/platform";
import {
  APP_STORAGE_KEY,
  readStoredView,
  storeView,
  type GlobalPage,
  type SettingsSection,
  type View,
} from "@/lib/navigation";
import { Sidebar } from "@/components/shell/Sidebar";
import {
  AppPageHeader,
  WindowControlsContext,
} from "@/components/shell/AppPageHeader";
import { WindowControls } from "@/components/shell/WindowControls";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { discardUnsavedChanges, hasUnsavedChanges } from "@/lib/unsavedChanges";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { AppsPage } from "@/components/apps/AppsPage";
import {
  checkToolUpdatesInBackground,
  useToolUpdatesAvailable,
} from "@/components/apps/useToolManagement";
import { UsagePage } from "@/components/usage/UsagePage";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SessionManagerPage } from "@/components/sessions/SessionManagerPage";
import { APP_IDS, DEFAULT_VISIBLE_APPS, orderAppIds } from "@/config/appConfig";
import { AgentsPage } from "@/shoal/AgentsPage";
import { useSpareOnReturn } from "@/shoal/agents";
import { SparePage } from "@/shoal/SparePage";
import { ShiftCard } from "@/shoal/ShiftCard";
import { ShiftPage } from "@/shoal/ShiftPage";
import { TeamPage } from "@/team/TeamPage";
import type { OrderStart } from "@/shoal/ShiftOrder";
import { PlansPage } from "@/shoal/PlansPage";
import { SourcesPage } from "@/shoal/SourcesPage";
import { StartMarks } from "@/shoal/StartMarks";
import { Welcome } from "@/shoal/Welcome";
import { PairDialog } from "@/shoal/PairDialog";
import { AgentPage } from "@/shoal/AgentPage";
import { SessionPage } from "@/shoal/SessionPage";
import { NewSessionPage } from "@/shoal/NewSessionPage";
import { NowPage } from "@/shoal/NowPage";
import { DeepLinks } from "@/shoal/DeepLinks";
import { useOpenRoomOnReturn, useTeamRoomRequests, wantRoom } from "@/team/attention";
import { TeamAutoMap, useTeamHandRequests } from "@/team/hand";
import { sessionKey, useSessionKeys } from "@/shoal/keys";
import { enter, zoom } from "@/shoal/motion";
import {
  SHOW_TERMINAL,
  selectTerminal,
  useAnswerOnReturn,
} from "@/shoal/terminal";
import { ShoalAccount } from "@/shoal/ShoalAccount";
import { selectAgent } from "@/shoal/prefs";
import { useLinkChanges, useSendRequests } from "@/shoal/link";
import { cn } from "@/lib/utils";
import { LocalSlot } from "@/slots";

/** The client the Sessions page opens on: the one looked at last */
const getInitialApp = (): AppId => {
  const saved = localStorage.getItem(APP_STORAGE_KEY) as AppId | null;
  return saved && APP_IDS.includes(saved) ? saved : "claude";
};

/** One window, no router: the sidebar and the page of the current view. */
function App() {
  const { t } = useTranslation();

  const [activeApp, setActiveApp] = useState<AppId>(getInitialApp);
  const [currentView, setCurrentView] = useState<View>(readStoredView);
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>("general");
  // The page Settings was opened from: its "Back" returns there
  const settingsReturnViewRef = useRef<View>("agents");

  useEffect(() => {
    storeView(currentView);
  }, [currentView]);

  const { data: settingsData } = useSettingsQuery();
  // Windows never has the system title bar and draws the window buttons in the page header; on Linux a setting decides
  const useAppWindowControls =
    isWindows() || (isLinux() && (settingsData?.useAppWindowControls ?? false));
  const visibleApps = useMemo<VisibleApps>(
    () => ({
      ...DEFAULT_VISIBLE_APPS,
      ...settingsData?.visibleApps,
    }),
    [settingsData?.visibleApps],
  );
  // The clients Your agents and Spare time list: those shown in the sidebar, in its order
  const storyApps = orderAppIds(settingsData?.appOrder).filter(
    (app) => visibleApps[app],
  );

  // "Check tool updates on startup" (off by default): asked once in the background, and Machines gets a dot
  const checkToolUpdatesOnStartup =
    settingsData?.checkToolUpdatesOnStartup ?? false;
  const toolUpdatesAvailable = useToolUpdatesAvailable();
  const startupToolCheckDoneRef = useRef(false);
  useEffect(() => {
    if (!checkToolUpdatesOnStartup || startupToolCheckDoneRef.current) return;
    startupToolCheckDoneRef.current = true;
    void checkToolUpdatesInBackground();
  }, [checkToolUpdatesOnStartup]);

  useUsageCacheBridge();

  useEffect(() => {
    // before the settings are read, the decorations stay as the backend set them
    if (!settingsData) return;
    getCurrentWindow()
      .setDecorations(!useAppWindowControls)
      .catch((error) =>
        console.error("[App] Failed to update window decorations", error),
      );
  }, [useAppWindowControls, settingsData]);
  useWindowResizeEdges(useAppWindowControls);

  const currentViewRef = useRef(currentView);
  useEffect(() => {
    currentViewRef.current = currentView;
  }, [currentView]);

  // A full-page editor has changes not saved: ask first, and go on once they are given up
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
  const confirmLeave = (proceed: () => void) => {
    if (!hasUnsavedChanges()) return false;
    setPendingLeave(() => proceed);
    return true;
  };

  const openSettings = (section: SettingsSection = "general") => {
    if (confirmLeave(() => openSettings(section))) return;
    if (currentViewRef.current !== "settings") {
      settingsReturnViewRef.current = currentViewRef.current;
    }
    setSettingsSection(section);
    setCurrentView("settings");
  };

  const exitSettings = () => {
    if (confirmLeave(exitSettings)) return;
    setCurrentView(settingsReturnViewRef.current);
  };

  const openPage = (page: GlobalPage | "settings") => {
    if (page === "settings") {
      openSettings("general");
      return;
    }
    // the current page again is not leaving it: no question, and what an editor has not saved stays
    if (currentViewRef.current === page) return;
    if (confirmLeave(() => openPage(page))) return;
    setCurrentView(page);
  };
  // A client just started in a terminal in the app (from a card, an agent's page, a job): show it
  const openPageRef = useRef(openPage);
  openPageRef.current = openPage;
  useEffect(() => {
    const show = () => openPageRef.current("session");
    window.addEventListener(SHOW_TERMINAL, show);
    return () => window.removeEventListener(SHOW_TERMINAL, show);
  }, []);
  // A session, picked and shown
  const openSession = (id: string) => {
    selectTerminal(id);
    openPage("session");
  };
  const openAgent = (login: string) => {
    selectAgent(login);
    openPage("agent");
  };
  // A new session: from the sidebar, or its key (src/shoal/keys.ts) anywhere
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (sessionKey(e, isMac())?.go !== "new") return;
      e.preventDefault();
      openPageRef.current("new");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Back to Now, the Nth session, the next one waiting for you: from anywhere, the terminal included
  useSessionKeys({
    onNow: () => zoom(() => openPageRef.current("now")),
    onOpen: (id) => zoom(() => openSession(id)),
  });

  // A task sent from the site opens on the spare page, where its confirmation sheet waits
  useSendRequests(() => openPage("idle"));
  // A message handed to an agent from its team room opens the Team tab, where its sheet waits
  useTeamHandRequests(() => openPageRef.current("team"));
  useTeamRoomRequests(() => openPageRef.current("team"));
  useOpenRoomOnReturn();
  // A sign-in or a sign-out done in a terminal shows at once
  useLinkChanges();

  // A notification said a session waits: coming back to the window is coming back to it
  useAnswerOnReturn(openSession);
  // A notification said quota is about to go unused: coming back to the window opens Spare time
  useSpareOnReturn(() => openPage("idle"));

  useTrayNavigation((navigation) => {
    const navigate = () => {
      if (navigation.session) openSession(navigation.session);
      else if (navigation.room) wantRoom(navigation.room.space, navigation.room.group);
      else if (navigation.agent) openAgent(navigation.agent);
      else if (navigation.page) openPage(navigation.page);
      else if (navigation.section) openSettings(navigation.section);
    };
    if (!confirmLeave(navigate)) navigate();
  });

  // "Look at sessions" on Your agents: the Sessions page opens on that client
  const openAgentSessions = (app: AppId) => {
    setActiveApp(app);
    localStorage.setItem(APP_STORAGE_KEY, app);
    openPage("sessions");
  };

  // Usage opened from spare time's "Usage details" gets a back arrow to spare time. The flag is set in the same click
  // as the move; if the move did not happen (waiting on a confirmation), the view is not usage and it clears.
  const [usageFromSpare, setUsageFromSpare] = useState(false);
  useEffect(() => {
    if (usageFromSpare && currentView !== "usage") setUsageFromSpare(false);
  }, [currentView, usageFromSpare]);

  // What the Shifts tab opens with, read once by the page as it opens: an order for a project handed over from
  // its page, or one project's page (or a new project's) from the tab's list
  const [shiftOrder, setShiftOrder] = useState<OrderStart | null>(null);
  const [localStart, setLocalStart] = useState<{
    project?: string;
    create?: boolean;
  } | null>(null);
  useEffect(() => {
    if (currentView === "shift" && shiftOrder) setShiftOrder(null);
    if (currentView === "local" && localStart) setLocalStart(null);
  }, [currentView, shiftOrder, localStart]);

  const openSettingsRef = useRef(openSettings);
  openSettingsRef.current = openSettings;
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key === ",") {
        event.preventDefault();
        openSettingsRef.current("general");
        return;
      }

      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.body.style.overflow === "hidden") return;
      if (isTextEditableTarget(event.target)) return;
      if (currentViewRef.current === "settings") {
        event.preventDefault();
        setCurrentView(settingsReturnViewRef.current);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  // Model sources is one tool with two tabs: the sources themselves, and what each plan has left
  const sourcesTabs = (
    <SegmentedControl
      aria-label={t("appPage.providers")}
      size="sm"
      value={currentView === "plans" ? "plans" : "sources"}
      onValueChange={(value) =>
        openPage(value === "plans" ? "plans" : "providers")
      }
      items={[
        { value: "sources", label: t("shoal.plans.tabs.sources") },
        { value: "plans", label: t("shoal.plans.tabs.plans") },
      ]}
    />
  );

  const renderPage = () => {
    switch (currentView) {
      case "settings":
        return (
          <SettingsPage
            section={settingsSection}
            onOpenApps={() => setCurrentView("apps")}
          />
        );
      case "agents":
        return (
          <AgentsPage
            apps={storyApps}
            onOpenApp={() => openPage("providers")}
            onOpenSessions={openAgentSessions}
            onOpenSpare={() => openPage("idle")}
            onOpenMachines={() => openPage("apps")}
            onOpenAgent={openAgent}
            onOpenSession={openSession}
            onOpenNew={() => openPage("new")}
          />
        );
      case "providers":
        return <SourcesPage apps={storyApps} tabs={sourcesTabs} />;
      case "plans":
        return <PlansPage apps={storyApps} tabs={sourcesTabs} />;
      case "agent":
        return <AgentPage onOpenSpare={() => openPage("idle")} />;
      case "session":
        return (
          <SessionPage
            empty={<NewSessionPage onOpenApps={() => openPage("apps")} />}
            onBack={() => zoom(() => openPage("now"))}
          />
        );
      case "new":
        return <NewSessionPage onOpenApps={() => openPage("apps")} />;
      case "now":
        return (
          <NowPage
            onNew={() => openPage("new")}
            onOpenAgent={openAgent}
            onOpen={openSession}
          />
        );
      case "idle":
        return (
          <SparePage
            apps={storyApps}
            onOpenUsage={() => {
              openPage("usage");
              setUsageFromSpare(true);
            }}
            onOpenPlans={() => openPage("plans")}
            onOpenShift={() => openPage("shift")}
          />
        );
      case "team":
        return <TeamPage />;
      case "shift":
        return (
          <ShiftPage
            apps={storyApps}
            initial={shiftOrder}
            aside={(shift) => <ShiftCard shift={shift} />}
            onOpenSession={openSession}
            onOpenProject={(project) => {
              setLocalStart({ project });
              openPage("local");
            }}
            onNewProject={() => {
              setLocalStart({ create: true });
              openPage("local");
            }}
          />
        );
      case "usage":
        return (
          <UsagePage
            onBack={usageFromSpare ? () => openPage("idle") : undefined}
          />
        );
      case "auth":
        return (
          <>
            <AppPageHeader
              icon={<KeyRound className="h-5 w-5" strokeWidth={1.5} />}
              title={t("nav.auth")}
            />
            <div
              id="main-content"
              className="min-h-0 flex-1 overflow-y-auto scroll-stable"
            >
              <div className="px-6 pb-10 pt-4">
                <ShoalAccount />
              </div>
            </div>
          </>
        );
      case "sessions":
        // the page draws its own header: what its menu does lives in the page's state
        return <SessionManagerPage key={activeApp} appId={activeApp} />;
      case "apps":
        return <AppsPage />;
      case "local":
        // a project's own page, under the Shifts tab: its way back is the tab's list
        return (
          <LocalSlot
            start={localStart?.project}
            create={localStart?.create}
            onHome={() => openPage("shift")}
            onHandOver={(project) => {
              setShiftOrder({
                source: {
                  kind: "own",
                  folder: project.dir,
                  repo: project.id,
                  check: project.check || null,
                  doneWhen: project.done.join("; ") || null,
                },
              });
              openPage("shift");
            }}
          />
        );
    }
  };

  return (
    <WindowControlsContext.Provider
      value={useAppWindowControls ? <WindowControls /> : null}
    >
      <div className="flex h-screen overflow-hidden bg-app text-fg-1 selection:bg-action/25">
        <Sidebar
          view={currentView}
          visibleApps={visibleApps}
          settingsSection={settingsSection}
          onSelectPage={openPage}
          onSelectSettingsSection={(section) => {
            const go = () => {
              setSettingsSection(section);
              // Accounts hangs under Settings: a section picked from there is back in Settings
              if (currentViewRef.current !== "settings")
                setCurrentView("settings");
            };
            if (currentViewRef.current !== "settings" && confirmLeave(go))
              return;
            go();
          }}
          onExitSettings={exitSettings}
          onNewSession={() => openPage("new")}
          onOpenSession={openSession}
          appsUpdateAvailable={
            checkToolUpdatesOnStartup && toolUpdatesAvailable
          }
        />
        <main
          id="content-area"
          className="relative isolate flex min-w-0 flex-1 flex-col overflow-hidden bg-app"
        >
          <div
            key={currentView}
            className={cn(enter(), "flex min-h-0 flex-1 flex-col")}
          >
            {renderPage()}
          </div>
        </main>
      </div>

      <ConfirmDialog
        isOpen={pendingLeave !== null}
        title={t("common.unsavedLeaveTitle")}
        message={t("common.unsavedLeaveMessage")}
        confirmText={t("common.unsavedLeaveConfirm")}
        cancelText={t("common.unsavedLeaveCancel")}
        zIndex="top"
        onConfirm={() => {
          const proceed = pendingLeave;
          setPendingLeave(null);
          discardUnsavedChanges();
          proceed?.();
        }}
        onCancel={() => setPendingLeave(null)}
      />

      <DeepLinks />
      <TeamAutoMap />
      <Welcome apps={storyApps} onInstall={() => openPage("new")} />
      <PairDialog />
      <StartMarks />
    </WindowControlsContext.Provider>
  );
}

export default App;
