import { listen } from "@tauri-apps/api/event";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, AtSign, Download, ExternalLink, House, LoaderCircle, LogOut, Monitor, PanelRight, RotateCw, UsersRound } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { settingsApi } from "@/lib/api/settings";
import { roomOf, teamApi, teamView, VIEW_EVENT, type AttentionItem, type TeamLink, type ViewHeard } from "@/lib/api/team";
import { roomOpened, roomPath, useTeamAttention, useWantedRoom, wantRoom } from "./attention";
import { focusTheDialog } from "./focus";
import { takeTeamHand, usePendingTeamHand } from "./hand";
import { FilesHere, filesHereKey } from "./FilesHere";
import { Told, tell } from "./notice";
import { errorText } from "@/shoal/errors";
import { HandSheet } from "./HandSheet";
import { RoomPanel } from "./RoomPanel";
import { meKey, personKey, siteErrorText, useMe, usePerson, useSignOut } from "./hooks";
import { SignIn } from "./SignIn";
import { forgetView, SiteView } from "./SiteView";
import { ThisComputer } from "./ThisComputer";

const SPACE_KEY = "shoal.team.space";
const PANEL_KEY = "shoal.team.panel";

/** The space a page of the site is in: `/spaces/lab/chat` is in `lab` */
export function spaceOf(url: string): string | null {
  try {
    const m = new URL(url).pathname.match(/^\/spaces\/([^/]+)/);
    return m && m[1] !== "new" ? decodeURIComponent(m[1]) : null;
  } catch {
    return null;
  }
}

/** Where the pages open: the space last open, else the person's first, else making one */
export function startOf(spaces: string[], kept: string | null): string {
  const space = kept && spaces.includes(kept) ? kept : spaces[0];
  return space ? `/spaces/${encodeURIComponent(space)}/chat` : "/spaces/new";
}

/** The team's messages for the person not yet read, newest first; one opens its room */
function ForYou({ items }: { items: AttentionItem[] }) {
  const { t } = useTranslation();
  if (!items.length) return null;
  const newest = [...items].reverse();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="mr-1 flex items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-waiting-text hover:bg-subtle"
          aria-label={t("team.forYou.label", { count: items.length })}
        >
          <AtSign className="h-3.5 w-3.5" />
          {items.length}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80">
        {newest.slice(0, 12).map((i) => (
          <DropdownMenuItem key={i.id} className="flex flex-col items-start gap-0.5" onSelect={() => wantRoom(i.space, i.group)}>
            <span className="text-[12px] text-fg-3">{t(`team.forYou.${i.why}`, { by: i.by, room: i.room })}</span>
            <span className="line-clamp-2 text-[13px]">{i.text}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void teamApi.attentionSeen().catch(() => undefined)}>{t("team.forYou.allRead")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Tool({ label, onClick, children, disabled }: { label: string; onClick: () => void; children: ReactNode; disabled?: boolean }) {
  return (
    <Button variant="quiet" size="icon-compact" title={label} aria-label={label} onClick={onClick} disabled={disabled}>
      {children}
    </Button>
  );
}

/**
 * The Team tab: the person's team spaces as the site shows them, in the app and signed in as the person (not as one
 * of their agents). The pages are the site's own, so the tab has all they have; what is the app's is around them:
 * signing in and out, getting about the pages, and what this computer does for the space.
 */
export function TeamPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: person, isPending } = usePerson();
  const signedIn = !!person?.login;
  const { data: me, error: meError, refetch: refetchMe } = useMe(signedIn);
  const signOut = useSignOut();
  const [space, setSpace] = useState<string | null>(() => localStorage.getItem(SPACE_KEY));
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [download, setDownload] = useState<Extract<ViewHeard, { kind: "download" }> | null>(null);
  const [computer, setComputer] = useState(false);
  const [pageUrl, setPageUrl] = useState<string | null>(null);
  const [panel, setPanel] = useState(() => localStorage.getItem(PANEL_KEY) !== "0");
  const [hand, setHand] = useState<TeamLink | null>(null);
  const waiting = usePendingTeamHand();
  const { data: forYou = [] } = useTeamAttention();
  const wanted = useWantedRoom();

  useEffect(() => {
    const off = listen<ViewHeard>(VIEW_EVENT, ({ payload }) => {
      if (payload.kind === "page") {
        setLoading(payload.loading);
        setPageUrl(payload.url);
        if (!payload.loading) {
          setFailed(null);
          // signing out in the pages ends the session the app kept: asking who it is says so
          void qc.invalidateQueries({ queryKey: meKey });
        }
        const s = spaceOf(payload.url);
        if (s) {
          localStorage.setItem(SPACE_KEY, s);
          setSpace(s);
        }
      } else if (payload.kind === "file") {
        if (payload.error) tell(errorText(t, payload.error), true);
        else tell(t("team.files.opened", { name: payload.name.split("/").pop() }));
        void qc.invalidateQueries({ queryKey: filesHereKey });
      } else if (payload.kind === "signed_out") {
        // the pages went to the site's sign-in: asking who the app is signed in as says whether its session ended
        // (then the tab signs in again, below), or only a link there was followed
        void qc.invalidateQueries({ queryKey: meKey });
      } else {
        setDownload(payload);
      }
    });
    return () => void off.then((f) => f());
  }, []);

  const out = !signedIn || me === null;
  // the site ended the session the app kept: the pages and the session go, and the tab signs in again
  useEffect(() => {
    if (!signedIn || me !== null) return;
    forgetView();
    signOut.mutate(undefined, { onSettled: () => qc.invalidateQueries({ queryKey: personKey }) });
  }, [signedIn, me]);
  const room = pageUrl ? roomOf(pageUrl) : null;
  // the pages change rooms in place (`history.replaceState`), with no page load: the tab follows their address
  useEffect(() => {
    if (out || !me) return;
    const read = () =>
      void teamView
        .url()
        .then((url) => url && setPageUrl((was) => (was === url ? was : url)))
        .catch(() => undefined);
    const timer = window.setInterval(read, 1500);
    return () => window.clearInterval(timer);
  }, [out, !!me]);
  // the room open is read: its items go; and a room asked for (a notification, the list above) is opened
  useEffect(() => {
    if (!room) return;
    roomOpened(room.space, room.group);
    if (forYou.some((i) => i.space === room.space && i.group === room.group))
      void teamApi.attentionSeen(room.space, room.group).catch(() => undefined);
  }, [room?.space, room?.group, forYou.length]);
  useEffect(() => {
    if (!wanted || out || !me) return;
    void teamView.go(roomPath(wanted.space, wanted.group)).catch(() => undefined);
  }, [wanted, out, !!me]);
  const togglePanel = () =>
    setPanel((on) => {
      localStorage.setItem(PANEL_KEY, on ? "0" : "1");
      return !on;
    });

  // a message handed over from a room (`shoal://v1/team`) opens its sheet once the person here is known
  useEffect(() => {
    if (!waiting || !me || !person?.login) return;
    const link = takeTeamHand();
    if (!link) return;
    if (link.site !== person.site) {
      tell(t("team.hand.otherSite", { site: link.site }), true);
      return;
    }
    setHand(link);
  }, [waiting, me, person?.login]);
  const spaces = me?.spaces.map((s) => s.login) ?? [];
  const start = wanted && spaces.includes(wanted.space) ? roomPath(wanted.space, wanted.group) : startOf(spaces, space);
  // the site was away and is back: pages that never came are opened now; one that did is left as it is, with what
  // its person was writing
  const down = !!meError;
  const wasDown = useRef(false);
  useEffect(() => {
    if (down) wasDown.current = true;
    else if (wasDown.current && me) {
      wasDown.current = false;
      void teamView
        .url()
        .then((url) => (url?.startsWith("about:") ? teamView.go(start) : undefined))
        .catch(() => undefined);
    }
  }, [down, !!me]);
  const header = (
    <AppPageHeader
      icon={<UsersRound className="h-4 w-4" strokeWidth={1.5} />}
      title={t("team.title")}
      subtitle={signedIn ? t("team.subtitle", { login: person!.login }) : t("team.subtitleOut")}
      titleExtra={loading && !out ? <LoaderCircle className="h-3.5 w-3.5 animate-spin text-fg-3" aria-label={t("team.loading")} /> : null}
      actions={
        !out &&
        me && (
          <div className="flex items-center gap-1">
            <ForYou items={forYou} />
            {download && (
              <button
                type="button"
                className="mr-1 flex max-w-[260px] items-center gap-1.5 truncate rounded-md px-2 py-1 text-[12px] text-fg-2 hover:bg-subtle"
                title={download.path}
                onClick={() => void teamView.reveal().catch(() => undefined)}
              >
                <Download className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {!download.done
                    ? t("team.view.downloading", { name: download.name })
                    : download.ok
                      ? t("team.view.downloaded", { name: download.name })
                      : t("team.view.downloadFailed", { name: download.name })}
                </span>
              </button>
            )}
            <Tool label={t("team.view.back")} onClick={() => void teamView.go("back")}>
              <ArrowLeft className="h-4 w-4" />
            </Tool>
            <Tool label={t("team.view.forward")} onClick={() => void teamView.go("forward")}>
              <ArrowRight className="h-4 w-4" />
            </Tool>
            <Tool label={t("team.view.reload")} onClick={() => void teamView.go("reload")}>
              <RotateCw className="h-4 w-4" />
            </Tool>
            <Tool label={t("team.view.home")} onClick={() => void teamView.go(startOf(spaces, space))}>
              <House className="h-4 w-4" />
            </Tool>
            <Tool label={panel ? t("team.room.hide") : t("team.room.show")} onClick={togglePanel} disabled={!room}>
              <PanelRight className="h-4 w-4" />
            </Tool>
            <Tool label={t("team.computer.title")} onClick={() => setComputer(true)} disabled={!space}>
              <Monitor className="h-4 w-4" />
            </Tool>
            <Tool
              label={t("team.openOnSite")}
              onClick={async () => {
                const url = (await teamView.url().catch(() => null)) ?? `${person?.site ?? ""}${start}`;
                await settingsApi.openExternal(url);
              }}
            >
              <ExternalLink className="h-4 w-4" />
            </Tool>
            <Tool
              label={t("team.signOut")}
              onClick={() => {
                forgetView();
                signOut.mutate();
              }}
            >
              <LogOut className="h-4 w-4" />
            </Tool>
          </div>
        )
      }
    />
  );

  if (isPending) return header;
  if (out) {
    return (
      <>
        {header}
        <SignIn site={person?.site ?? ""} />
      </>
    );
  }
  if (!me) {
    return (
      <>
        {header}
        <div className="p-6 text-body">
          <p className={meError ? "text-danger" : "text-fg-3"} role={meError ? "alert" : undefined}>
            {meError ? siteErrorText(t, meError) : t("team.loading")}
          </p>
          {meError && (
            <div className="mt-3 flex items-center gap-3">
              <Button variant="neutral" size="compact" onClick={() => void refetchMe()}>
                {t("team.retry")}
              </Button>
              <span className="text-[12px] text-fg-3">{t("team.retrying")}</span>
            </div>
          )}
        </div>
      </>
    );
  }
  return (
    <>
      {header}
      {(failed || meError) && (
        <p className="border-b border-border px-5 py-2 text-[12px] text-danger" role="alert">
          {failed ?? `${siteErrorText(t, meError)} · ${t("team.retrying")}`}
        </p>
      )}
      <Told />
      <FilesHere />
      <div id="main-content" className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <SiteView start={start} onError={setFailed} />
        </div>
        {room && panel && <RoomPanel key={`${room.space}/${room.group}`} space={room.space} group={room.group} />}
      </div>
      {hand && <HandSheet link={hand} agents={me.spaces.find((s) => s.login === hand.space)?.agents ?? []} onClose={() => setHand(null)} />}
      <Dialog open={computer} onOpenChange={setComputer}>
        <DialogContent className="max-w-md" closeButton onOpenAutoFocus={focusTheDialog}>
          <DialogHeader className="border-b-0 bg-transparent pb-0">
            <DialogTitle className="text-[15px] font-semibold">
              {t("team.computer.title")}
              {space && <span className="ml-2 font-normal text-fg-3">{space}</span>}
            </DialogTitle>
          </DialogHeader>
          <div className="px-6 pb-6 pt-3">{space && <ThisComputer space={space} agents={me.spaces.find((s) => s.login === space)?.agents ?? []} />}</div>
        </DialogContent>
      </Dialog>
    </>
  );
}
