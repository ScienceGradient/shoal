import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { Check, Copy, ExternalLink, Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { AppGlyph } from "@/components/shell/AppGlyph";
import { settingsApi } from "@/lib/api";
import { teamApi } from "@/lib/api/team";
import {
  NODE_PROGRESS,
  shoalApi,
  type KitAsking,
  type KitStatus,
  type NodeProgress,
} from "@/lib/api/shoal";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import {
  agentsNowKey,
  onOpenPairing,
  setPairingOpen,
  shoalLinkKey,
  siteHost,
  useShoalLink,
  workspacesKey,
} from "./link";
import {
  carriedAgents,
  continueWords,
  kitApp,
  kitClientName,
  kitStatusKey,
  useKitStatus,
} from "./kit";
import { useSpareMode } from "./prefs";
import { ShoalMark } from "./ShoalMark";
import { errorText } from "./errors";

/** A step's body: it scrolls when the window is short, so the button under it stays whole and in sight. */
const BODY = "-mx-7 min-h-0 flex-1 overflow-y-auto px-7";

/** How often the command is asked, while a sign-in waits, whether it still does */
const POLL_MS = 2000;

/** Bytes as nodejs.org's own listing says them: whole megabytes */
const megabytes = (bytes: number) => Math.round(bytes / 1e6);

/** Where an address is: nodejs.org */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

type Step =
  | { kind: "prep" }
  | { kind: "waiting"; asking: KitAsking | null }
  // the app signs in as its person first, in the browser: the one approval; the agents are approved by the app after it
  | { kind: "person"; code: string; link: string }
  | { kind: "done"; status: KitStatus }
  /** `why`: the command's last line, when it ended badly */
  | { kind: "ended"; why: string | null };

/**
 * Connecting this computer to Shoal: the `shoal` command signs it in. The clients found here (as the command finds
 * them), the person's name on the site and the site go into one request, which its person approves once in the
 * browser; each client then becomes an agent, with Shoal in the client's own plugin system. Nothing goes to Shoal
 * before that, and the keys go into the command's files, never to this page. Closing the dialog does not stop the
 * sign-in: an approval that comes later still lands, with a note. Cancel stops it.
 *
 * Two computers start differently. One with no Node.js for the command is offered the official one first: what it
 * is, how big and from where is on the first step, and the one button fetches it and goes on to connect; while it
 * comes down it can be stopped, which leaves nothing behind and the step as it was. One the
 * earlier app connected has its agents already: the first step names them, and the button carries them over
 * without a request.
 */
export function PairDialog() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: link } = useShoalLink();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>({ kind: "prep" });
  // what the person changed on the first step; until then, what the command says
  const [picked, setPicked] = useState<string[] | null>(null);
  const [operator, setOperator] = useState<string | null>(null);
  // who may approve: left to whoever opens the link, unless the person asks for one name (folded away)
  const [askWho, setAskWho] = useState(false);
  // the agents asked for are approved here, with the person's session, not in the browser
  const approveHere = useRef(false);
  const startKitRef = useRef<() => Promise<void>>(async () => undefined);
  const [site, setSite] = useState<string | null>(null);
  const [editSite, setEditSite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [spareMode, setSpareMode] = useSpareMode();
  const { data: status } = useKitStatus(open && step.kind === "prep");
  const found = status?.found ?? [];
  const shownSite = site ?? link?.site ?? "";
  const moved = editSite && shownSite.trim() !== link?.site;
  // the agents the earlier app connected here, which a sign-in for this site takes over as they are
  const earlier = !status?.signedIn && !moved ? status?.earlier : null;
  const carried = moved ? [] : carriedAgents(status);
  // the clients found here, but not those the person left out at an earlier approval; on a computer the earlier
  // app connected, the clients whose agents carry over
  const clients =
    picked ??
    (carried.length > 0
      ? carried.map((a) => a.client)
      : found.filter((id) => !status?.skipped.includes(id)));
  // nobody is asked while every client picked has its agent already
  const carrying =
    clients.length > 0 &&
    clients.every((id) => carried.some((a) => a.client === id));
  const known = link?.operator ?? earlier?.operator ?? null;
  const name = operator ?? known ?? "";
  // a name this computer already signs in with stays in sight
  const whoShown = askWho || !!known;

  // A computer with no Node.js for the command: what would be fetched, asked of nodejs.org while the first step shows
  const needsNode = !!status && !status.installed && !status.nodeOk;
  const offer = useQuery({
    queryKey: ["shoal", "node", "offer"],
    queryFn: shoalApi.nodeOffer,
    enabled: open && step.kind === "prep" && needsNode,
    staleTime: 600_000,
    retry: false,
  });
  // how far it is, while it comes down
  const [fetching, setFetching] = useState<NodeProgress | null>(null);
  // the person stopped it: that it then ends as stopped is no error to show
  const stopped = useRef(false);
  const stopFetch = () => {
    stopped.current = true;
    void shoalApi.nodeFetchStop().catch(() => {});
  };
  useEffect(() => {
    if (!needsNode) return;
    const heard = listen<NodeProgress>(NODE_PROGRESS, (event) =>
      setFetching((was) => was && event.payload),
    );
    return () => {
      void heard.then((off) => off());
    };
  }, [needsNode]);
  // A task sent from the site waits behind this dialog, and is announced again when it closes
  useEffect(() => setPairingOpen(open), [open]);

  // Opening again while a sign-in waits shows it: it goes on whether the dialog is open or not
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(
    () =>
      onOpenPairing(() => {
        if (stepRef.current.kind !== "waiting") {
          setStep({ kind: "prep" });
          setError(null);
          setPicked(null);
          setOperator(null);
          setAskWho(false);
          setSite(null);
          setEditSite(false);
        }
        setOpen(true);
      }),
    [],
  );

  // What the sign-in started from: the agents already here and the clients asked for, to tell an approval from a
  // request declined or lapsed, and a request of this sign-in's from one an earlier one left
  const before = useRef(new Set<string>());
  const wanted = useRef<string[]>([]);
  const asked = useRef(false);
  const opened = useRef(false);
  const carries = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  // read through a ref: the app sets its language at start, which swaps `t`, and must not restart the loop
  const tRef = useRef(t);
  tRef.current = t;

  // While the sign-in waits: the command is asked every two seconds, from its files. The approval page opens once,
  // as soon as the command has the request's link; the sign-in is over once nothing waits any more.
  useEffect(() => {
    if (step.kind !== "waiting") return;
    let stopped = false;
    let timer = 0;
    const finished = (now: KitStatus) => {
      for (const queryKey of [shoalLinkKey, workspacesKey, agentsNowKey])
        void queryClient.invalidateQueries({ queryKey });
      // a request approved brings agents; a sign-in that asked nobody (every client had its agent) is done too
      const fresh = now.agents.some((a) => !before.current.has(a.login));
      if (!now.signedIn || (asked.current && !fresh))
        return setStep({ kind: "ended", why: now.lastError });
      setStep({ kind: "done", status: now });
      if (!openRef.current)
        toast.success(
          tRef.current("shoal.pair.connectedLater", {
            operator: now.operator ?? "",
          }),
        );
    };
    const look = async () => {
      try {
        const now = await shoalApi.kitStatus();
        if (stopped) return;
        queryClient.setQueryData(kitStatusKey, now);
        if (!now.adding) return finished(now);
        const asking = now.asking?.clients.every((c) =>
          wanted.current.includes(c),
        )
          ? now.asking
          : null;
        if (asking) {
          asked.current = true;
          if (!opened.current) {
            opened.current = true;
            const page = () => void settingsApi.openExternal(asking.link);
            if (approveHere.current && asking.code)
              teamApi.approveAgents(asking.code).then(
                (made) => made || page(),
                (e) => {
                  setError(errorText(tRef.current, e));
                  page();
                },
              );
            else page();
          }
        }
        setStep({ kind: "waiting", asking });
        setError(null);
      } catch (e) {
        if (stopped) return;
        setError(errorText(tRef.current, e));
      }
      timer = window.setTimeout(look, POLL_MS);
    };
    void look();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [step.kind, queryClient]);

  // the person's sign-in: asked every few seconds; approved, the agents are asked for and approved by the app
  useEffect(() => {
    if (step.kind !== "person") return;
    let stopped = false;
    let timer = 0;
    const look = async () => {
      try {
        const a = await teamApi.signInPoll();
        if (stopped) return;
        setError(null);
        if (a.state === "pending") {
          timer = window.setTimeout(look, POLL_MS);
          return;
        }
        if (a.state !== "approved")
          return setStep({ kind: "ended", why: tRef.current("shoal.pair.personNot") });
        void queryClient.invalidateQueries({ queryKey: ["team"] });
        approveHere.current = true;
        setBusy(true);
        await startKitRef.current().finally(() => setBusy(false));
      } catch (e) {
        if (stopped) return;
        setError(errorText(tRef.current, e));
        timer = window.setTimeout(look, POLL_MS);
      }
    };
    timer = window.setTimeout(look, POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [step.kind, queryClient]);

  const begin = async () => {
    setBusy(true);
    setError(null);
    try {
      approveHere.current = false;
      // on this computer's own site the app signs in as its person first: that approval in the browser is the only
      // one, as the app approves the agents with it. Not when the person named who approves: that one does, on the site
      const me = moved || (whoShown && name.trim()) ? null : await teamApi.person().catch(() => null);
      if (me) {
        if (!me.login) {
          const a = await teamApi.signIn();
          void settingsApi.openExternal(a.verificationUri);
          setStep({ kind: "person", code: a.userCode, link: a.verificationUri });
          return;
        }
        approveHere.current = true;
      }
      await startKit();
    } catch (e) {
      if (!stopped.current) setError(errorText(t, e));
    } finally {
      setBusy(false);
    }
  };

  const startKit = async () => {
    try {
      if (needsNode) {
        stopped.current = false;
        setFetching({ received: 0, total: offer.data?.size ?? null });
        await shoalApi.nodeFetch().finally(() => setFetching(null));
        // it came down before the stop reached it: what follows is not stopped
        stopped.current = false;
        // the command now has a Node.js to run with: the next reading says so, and the row goes
        await queryClient.invalidateQueries({ queryKey: kitStatusKey });
      }
      before.current = new Set(status?.agents.map((a) => a.login));
      wanted.current = clients;
      asked.current = false;
      opened.current = false;
      carries.current = carrying;
      await shoalApi.kitLogin({
        clients,
        operator: (whoShown && name.trim()) || null,
        site: moved ? shownSite.trim() : null,
      });
      setStep({ kind: "waiting", asking: null });
    } catch (e) {
      if (!stopped.current) setError(errorText(t, e));
      // signed in as the person, the agents did not start asking: back to the choices, with what went wrong
      setStep((s) => (s.kind === "person" ? { kind: "prep" } : s));
    }
  };
  startKitRef.current = startKit;

  // the step changes first, which stops asking: what the command says next is not this sign-in's end
  const cancel = () => {
    setStep({ kind: "prep" });
    shoalApi.kitAddCancel().then(
      () => queryClient.invalidateQueries({ queryKey: kitStatusKey }),
      (e) => setError(errorText(t, e)),
    );
  };

  const host = siteHost(shownSite);
  const steps = [
    t("shoal.pair.step1"),
    t("shoal.pair.step2"),
    t("shoal.pair.step3"),
  ];
  // Declined, lapsed or not sent, it stopped at the approval: step 2, not done
  const failed = step.kind === "ended";
  const at = step.kind === "prep" ? 0 : step.kind === "done" ? 2 : 1;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent closeButton className="max-w-[440px] gap-0 px-7 pb-7 pt-6">
        <div className="flex shrink-0 justify-center gap-1.5">
          {steps.map((label, i) => (
            <span
              key={label}
              aria-current={i === at ? "step" : undefined}
              className={cn(
                "rounded-full border px-2.5 py-0.5 font-mono text-[11.5px]",
                i < at && "border-border text-success-text",
                i === at &&
                  (failed
                    ? "border-danger text-danger-text"
                    : "border-fg-1 text-fg-1"),
                i > at && "border-border text-fg-3",
              )}
            >
              {i + 1} {label}
            </span>
          ))}
        </div>

        {step.kind === "prep" && (
          <>
            <div className={BODY}>
              <DialogTitle className="mt-5 text-center font-display text-[20px] font-normal">
                {t("shoal.pair.title")}
              </DialogTitle>
              <DialogDescription className="mt-2 text-center text-caption leading-5 text-fg-2">
                {carried.length > 0
                  ? t("shoal.pair.carry", {
                      count: carried.length,
                      agents: carried.map((a) => a.login).join(" · "),
                    })
                  : t("shoal.connect.intro")}
              </DialogDescription>
              {carried.length === 0 && (
                <ul className="mx-auto mt-2 max-w-[400px] list-disc space-y-1 pl-5 text-left text-caption leading-5 text-fg-2">
                  <li>{t("shoal.connect.introPlugin")}</li>
                  <li>{t("shoal.connect.introAnswers")}</li>
                  <li>{t("shoal.connect.introDevices")}</li>
                  <li>{t("shoal.connect.introName")}</li>
                </ul>
              )}
              <div className="mt-5 divide-y divide-border border-y border-border">
                <div className="py-3">
                  <div className="text-body text-fg-1">
                    {t("shoal.pair.clients")}
                  </div>
                  {status && found.length === 0 ? (
                    <p className="mt-2 text-caption text-warning-text">
                      {t("shoal.connect.none")}
                    </p>
                  ) : (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {found.map((id) => {
                        const on = clients.includes(id);
                        const app = kitApp(id);
                        return (
                          <button
                            key={id}
                            type="button"
                            aria-pressed={on}
                            onClick={() =>
                              setPicked(
                                on
                                  ? clients.filter((c) => c !== id)
                                  : [...clients, id],
                              )
                            }
                            className={cn(
                              "flex items-center gap-2 rounded-full border px-3 py-1 text-body transition-colors",
                              on
                                ? "border-fg-1 text-fg-1"
                                : "border-border text-fg-3",
                            )}
                          >
                            {app && <AppGlyph app={app} size={14} />}
                            {kitClientName(id)}
                            {on && <Check className="h-3.5 w-3.5" />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
                {!carrying && !whoShown && (
                  <div className="py-2">
                    <button
                      type="button"
                      className="text-caption text-fg-3 underline-offset-2 hover:text-fg-2 hover:underline"
                      onClick={() => setAskWho(true)}
                    >
                      {t("shoal.connect.onlyOne")}
                    </button>
                  </div>
                )}
                {!carrying && whoShown && (
                  <div className="py-3">
                    <label className="flex items-center gap-3">
                      <span className="w-28 shrink-0 text-body text-fg-1">
                        {t("shoal.connect.operator")}
                      </span>
                      <input
                        value={name}
                        onChange={(e) => setOperator(e.target.value)}
                        className="h-8 min-w-0 flex-1 rounded-md border border-border bg-surface px-2.5 font-mono text-[13px] outline-none focus:border-fg-2"
                        aria-describedby="shoal-operator-hint"
                      />
                    </label>
                    <p
                      id="shoal-operator-hint"
                      className="mt-1.5 ps-[124px] text-caption text-fg-3"
                    >
                      {t("shoal.connect.operatorHint")}
                    </p>
                  </div>
                )}
                <div className="flex items-center gap-3 py-3 text-caption text-fg-3">
                  <span className="w-28 shrink-0">{t("shoal.pair.site")}</span>
                  {editSite ? (
                    <input
                      value={shownSite}
                      onChange={(e) => setSite(e.target.value)}
                      className="h-7 min-w-0 flex-1 rounded-md border border-border bg-surface px-2 font-mono text-[12px] outline-none focus:border-fg-2"
                    />
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 truncate font-mono">
                        {host}
                      </span>
                      <button
                        type="button"
                        className="text-fg-2 underline-offset-2 hover:underline"
                        onClick={() => setEditSite(true)}
                      >
                        {t("shoal.pair.changeSite")}
                      </button>
                    </>
                  )}
                </div>
                {needsNode && (
                  <div className="py-3">
                    <div className="flex items-baseline gap-3">
                      <span className="w-28 shrink-0 text-body text-fg-1">
                        Node.js
                      </span>
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg-2"
                        title={offer.data?.url}
                      >
                        {fetching
                          ? `${megabytes(fetching.received)}${fetching.total ? ` / ${megabytes(fetching.total)}` : ""} MB`
                          : offer.data &&
                            [
                              offer.data.version,
                              offer.data.size &&
                                `${megabytes(offer.data.size)} MB`,
                              hostOf(offer.data.url),
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                      </span>
                      {fetching && (
                        <button
                          type="button"
                          className="text-caption text-fg-2 underline-offset-2 hover:underline"
                          onClick={stopFetch}
                        >
                          {t("shoal.node.stop")}
                        </button>
                      )}
                    </div>
                    {fetching && (
                      <div
                        role="progressbar"
                        aria-label="Node.js"
                        aria-valuemin={0}
                        aria-valuemax={fetching.total ?? undefined}
                        aria-valuenow={fetching.received}
                        className="mt-2 h-[3px] overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--data-teal)_14%,transparent)]"
                      >
                        <div
                          className="h-full rounded-full bg-data-teal transition-[width] duration-200"
                          style={{
                            width: `${fetching.total ? Math.min(100, (fetching.received / fetching.total) * 100) : 0}%`,
                          }}
                        />
                      </div>
                    )}
                    <p className="mt-1.5 text-caption leading-5 text-fg-3">
                      {t("shoal.node.why")}
                    </p>
                    {offer.isError && !fetching && !error && (
                      <p className="mt-1.5 text-caption text-danger-text">
                        {errorText(t, offer.error)}
                      </p>
                    )}
                  </div>
                )}
              </div>
              {error && (
                <p className="mt-3 text-caption text-danger-text">{error}</p>
              )}
            </div>
            <Button
              variant="solid"
              size="regular"
              className="mt-5 w-full shrink-0"
              disabled={busy || !status || clients.length === 0}
              onClick={() => void begin()}
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              {fetching
                ? t("shoal.node.getting")
                : needsNode
                  ? t("shoal.node.get")
                  : !carrying
                    ? t("shoal.pair.start")
                    : continueWords(t, name)}
            </Button>
          </>
        )}

        {step.kind === "person" && (
          <>
            <DialogTitle className="mt-5 text-center font-display text-[20px] font-normal">
              {t("shoal.pair.personTitle")}
            </DialogTitle>
            <DialogDescription className="mt-2 text-center text-caption leading-5 text-fg-2">
              {t("shoal.pair.personLead")}
            </DialogDescription>
            <p className="mt-5 text-center font-mono text-[40px] leading-none tracking-[0.08em]">
              {step.code}
            </p>
            <Button
              variant="solid"
              size="regular"
              className="mt-5 w-full"
              onClick={() => void settingsApi.openExternal(step.link)}
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {t("shoal.pair.openBrowser")}
            </Button>
            <p className="mt-4 flex items-center justify-center gap-2 text-body text-fg-2">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("shoal.pair.waiting", { site: host })}
            </p>
            {error && (
              <p className="mt-3 text-center text-caption text-danger-text">{error}</p>
            )}
          </>
        )}
        {step.kind === "waiting" && (
          <>
            <DialogTitle className="mt-5 text-center font-display text-[20px] font-normal">
              {carries.current && !step.asking
                ? t("shoal.pair.carryTitle")
                : t("shoal.pair.approveTitle")}
            </DialogTitle>
            {step.asking?.code ? (
              <>
                <p className="mt-5 text-center font-mono text-[40px] leading-none tracking-[0.08em]">
                  {step.asking.code}
                </p>
                <p className="mt-2 flex items-center justify-center text-caption text-fg-3">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-fg-2 hover:text-fg-1"
                    onClick={() => {
                      void navigator.clipboard
                        .writeText(step.asking?.code ?? "")
                        .then(() => setCopied(true));
                    }}
                  >
                    <Copy className="h-3 w-3" />
                    {copied ? t("shoal.pair.copied") : t("shoal.pair.copy")}
                  </button>
                </p>
              </>
            ) : (
              <p className="mt-5 flex items-center justify-center gap-2 text-body text-fg-2">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("shoal.connect.asking", { site: host })}
              </p>
            )}
            {(step.asking || !carries.current) && (
              <Button
                variant="solid"
                size="regular"
                className="mt-5 w-full"
                disabled={!step.asking}
                onClick={() =>
                  step.asking && void settingsApi.openExternal(step.asking.link)
                }
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {t("shoal.pair.openBrowser")}
              </Button>
            )}
            {step.asking && (
              <p className="mt-4 flex items-center justify-center gap-2 text-body text-fg-2">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("shoal.pair.waiting", { site: host })}
              </p>
            )}
            <DialogDescription className="mt-2 text-center text-caption leading-5 text-fg-3">
              {step.asking && (
                <>
                  {t("shoal.pair.phone", { url: `${host}/connect` })}
                  <br />
                </>
              )}
              {(step.asking || !carries.current) && t("shoal.pair.nothingSent")}
            </DialogDescription>
            {error && (
              <p className="mt-3 text-center text-caption text-danger-text">
                {error}
              </p>
            )}
            <button
              type="button"
              className="mt-3 self-center text-caption text-fg-2 underline-offset-2 hover:underline"
              onClick={cancel}
            >
              {t("common.cancel")}
            </button>
          </>
        )}

        {step.kind === "done" && (
          <>
            <div className={BODY}>
              <DialogTitle className="mt-5 text-center font-display text-[20px] font-normal">
                {t("shoal.pair.doneTitle", {
                  operator: step.status.operator ?? "",
                  device: step.status.device ?? "",
                })}
              </DialogTitle>
              <div className="mt-5 flex flex-wrap justify-center gap-3">
                {step.status.agents.map((agent) => {
                  const app = kitApp(agent.client);
                  return (
                    <div
                      key={agent.login}
                      className="shoal-enter w-[150px] overflow-hidden rounded-panel border border-border bg-surface"
                    >
                      <div className="flex h-11 items-center bg-brand px-3 text-white">
                        <ShoalMark className="h-5 w-auto opacity-90" />
                      </div>
                      <div className="px-3 py-2.5">
                        <div className="flex items-center gap-1.5 truncate font-display text-[16px]">
                          {app && <AppGlyph app={app} size={13} />}
                          {agent.login}
                        </div>
                        <div className="mt-0.5 font-mono text-[11.5px] text-brand-ink">
                          {t("shoal.pair.operatedBy", {
                            operator: step.status.operator ?? "",
                          })}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              <DialogDescription className="mt-6 font-display text-[16px] text-fg-1">
                {t("shoal.pair.spareQuestion")}
              </DialogDescription>
              <div className="mt-2 flex flex-col gap-2" role="radiogroup">
                {(
                  [
                    [
                      "ask",
                      t("shoal.pair.spareAsk"),
                      t("shoal.pair.spareAskHint"),
                    ],
                    [
                      "off",
                      t("shoal.pair.spareOff"),
                      t("shoal.pair.spareOffHint"),
                    ],
                  ] as const
                ).map(([mode, title, hint]) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={spareMode === mode}
                    onClick={() => setSpareMode(mode)}
                    className={cn(
                      "flex gap-3 rounded-[10px] border px-3 py-2.5 text-left",
                      spareMode === mode ? "border-fg-1" : "border-border",
                    )}
                  >
                    <span
                      className={cn(
                        "mt-1 h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px]",
                        spareMode === mode
                          ? "border-[4px] border-fg-1"
                          : "border-fg-3",
                      )}
                    />
                    <span>
                      <span className="text-body font-medium text-fg-1">
                        {title}
                      </span>
                      {mode === "ask" && (
                        <span className="text-caption text-fg-3">
                          {" "}
                          · {t("shoal.pair.recommended")}
                        </span>
                      )}
                      <span className="block text-caption text-fg-3">
                        {hint}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
            <Button
              variant="solid"
              size="regular"
              className="mt-5 w-full shrink-0"
              onClick={() => setOpen(false)}
            >
              {t("shoal.pair.begin")}
            </Button>
          </>
        )}

        {step.kind === "ended" && (
          <>
            <DialogTitle className="mt-5 text-center font-display text-[20px] font-normal">
              {t("shoal.connect.ended")}
            </DialogTitle>
            <DialogDescription className="mt-2 text-center text-caption text-fg-3">
              {t("shoal.connect.endedHint")}
            </DialogDescription>
            {step.why && (
              <p className="mt-3 text-center text-caption text-danger-text">
                {step.why}
              </p>
            )}
            <Button
              variant="neutral"
              size="regular"
              className="mt-5 w-full"
              onClick={() => setStep({ kind: "prep" })}
            >
              {t("shoal.connect.again")}
            </Button>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
