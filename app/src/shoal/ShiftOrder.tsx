import { useId, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronRight,
  CircleCheck,
  Flag,
  Folder,
  Loader2,
  Minus,
  Plus,
  Target,
} from "lucide-react";
import type { AppId } from "@/lib/api";
import { settingsApi } from "@/lib/api";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import {
  countdown,
  forecast,
  homePath,
  quotaWindows,
  usableSpare,
  useAgentQuotasState,
  useTick,
  type QuotaWindow,
} from "./agents";
import { windowSpan } from "@/components/quota/rule";
import { errorText } from "./errors";
import { isPaired, linkedAgents, openPairing, useShoalLink } from "./link";
import { enter } from "./motion";
import { readPref, useKeepPercent, writePref } from "./prefs";
import { Fish } from "./SessionTile";
import {
  REVIEWERS,
  SCOPES,
  defaultUpTo,
  shareText,
  shiftApi,
  useShiftAct,
  type Reviewer,
  type ShiftSource,
  type ShiftStart,
  type ShiftWhen,
} from "./shift";
import { ShiftBar, SpareBar, quotaName } from "./ShiftBudget";
import { normalizeTask } from "./delegation";
import { folderName } from "./terminal";

/**
 * The clients a shift can run in, in this version; the back end refuses the others. Another client the person has
 * still shows, in its place, and says it comes later.
 */
const SHIFT_CLIENTS: AppId[] = ["claude"];
const canWork = (app: AppId) => SHIFT_CLIENTS.includes(app);

/** The time limits offered, in minutes (the send sheet's); 0 is none */
const LIMITS = [0, 30, 60, 120];
/** The most helpers at once */
const MOST_AT_ONCE = 6;
/** The most a sentence of the person's own may be, as the send sheet takes it */
const SAY_MAX = 600;
/** How long away from the computer starts a shift, where that is ticked */
const IDLE_MINUTES = 10;
const NIGHT = { from: "0:00", to: "8:00" };
const HOURS = Array.from({ length: 24 }, (_, hour) => `${hour}:00`);

/**
 * The order as it was last left on this computer: what is being written is still there after a look at another
 * page, and the choices (which way, when) are the next order's too
 */
export const ORDER_KEY = "shoal-workbench:shift:order";

interface Draft {
  kind: "own" | "shoal";
  folder: string;
  aim: string;
  doneWhen: string;
  check: string;
  scope: string[];
  first: string;
  repeat: boolean;
  tokens: string;
  say: string;
  when: ShiftWhen;
}

const NOW: ShiftWhen = {
  now: true,
  idleMinutes: null,
  nightly: null,
  beforeReset: false,
};

function readDraft(): Partial<Draft> {
  try {
    return JSON.parse(readPref(ORDER_KEY) ?? "{}") as Partial<Draft>;
  } catch {
    return {};
  }
}

/** What an order opens with, where it is not the last one left here: a project handed over, or an earlier shift */
export interface OrderStart {
  source?: ShiftSource;
  asked?: string;
  when?: ShiftWhen;
  /** The time limit of the shift this order repeats */
  minutes?: number;
  tokens?: string;
  points?: number | null;
}

/** A time limit as its pill says it: 30m, 1h */
const limitText = (minutes: number) =>
  minutes % 60 ? `${minutes}m` : `${minutes / 60}h`;

/** A row of the order: its name in the margin, as the send sheet names its rows */
function Part({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[76px_minmax(0,1fr)] gap-x-4 py-2">
      <div className="pt-[5px] font-mono text-badge font-medium uppercase tracking-[0.08em] text-fg-3">
        {name}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** A choice that can hold beside others: a pill, dark-ringed when it holds */
function Pill({
  on,
  onToggle,
  disabled,
  radio,
  children,
}: {
  on: boolean;
  onToggle?: () => void;
  disabled?: boolean;
  /** One of a group where one holds */
  radio?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role={radio ? "radio" : "checkbox"}
      aria-checked={on}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "inline-flex min-h-7 items-center gap-1.5 rounded-full border px-3 text-body transition-colors",
        disabled
          ? "cursor-not-allowed border-dashed border-border text-fg-3"
          : on
            ? "border-fg-1 text-fg-1"
            : "border-border text-fg-3 hover:text-fg-2",
      )}
    >
      {children}
    </button>
  );
}

/** One field of an own project: its mark, its name, and the field, as cells of the fields' one grid */
function Field({
  icon: Icon,
  label,
  mono,
  ...input
}: {
  icon: typeof Folder;
  label: string;
  mono?: boolean;
} & React.InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <>
      <Icon className="h-4 w-4 text-fg-3" strokeWidth={1.5} />
      <label htmlFor={id} className="whitespace-nowrap text-caption text-fg-2">
        {label}
      </label>
      <input
        id={id}
        className={cn(
          fieldClass,
          "col-span-2 h-8",
          mono && "font-mono text-caption",
        )}
        {...input}
      />
    </>
  );
}

/**
 * The shift order: what the person fills in to hand spare quota over. Its rows are the three steps the feature is
 * told in (what to do, how much to give, when), then who works, and what the lead will report and how it stops,
 * each said once. What to do is a project of the person's own (its folder, the aim, what counts as done, its check)
 * or work found on Shoal (an activity, or what the lead picks). How much is one window, the one that will lose the
 * most: the part that would go unused is framed and given until the person sets a share themselves. When is any of
 * four times; without "now" the order waits, and its last line says for what. One button hands it over; what is
 * sent is what the form shows.
 */
export function ShiftOrder({
  apps,
  initial,
  children,
}: {
  /** The clients listed, in the sidebar's order */
  apps: AppId[];
  initial?: OrderStart | null;
  /** What stands beside the order in a wide window and under it in a narrow one: the summaries, the projects */
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const now = useTick(30_000);
  const [keep] = useKeepPercent();
  const { quotas } = useAgentQuotasState(apps);
  const { data: link } = useShoalLink();
  const paired = isPaired(link);
  const [busy, act] = useShiftAct();
  const formId = useId();

  const [draft, setDraft] = useState<Draft>(() => {
    const left = readDraft();
    const from = initial?.source;
    const [aim = "", ...rest] = (initial?.asked ?? "").split("\n");
    return {
      kind: from?.kind ?? left.kind ?? "own",
      folder: (from?.kind === "own" ? from.folder : left.folder) ?? "",
      check: (from?.kind === "own" ? from.check : left.check) ?? "",
      doneWhen: (from?.kind === "own" ? from.doneWhen : left.doneWhen) ?? "",
      first: (from?.kind === "shoal" ? from.first : left.first) ?? "",
      repeat:
        from?.kind === "shoal" ? !from.singleTask : (left.repeat ?? false),
      tokens: initial?.tokens ?? left.tokens ?? "",
      scope: (from?.kind === "shoal" ? from.scope : left.scope) ?? [],
      aim: from?.kind === "shoal" ? "" : aim || (from ? "" : (left.aim ?? "")),
      say:
        from?.kind === "shoal"
          ? (initial?.asked ?? "")
          : rest.join("\n") || (from ? "" : (left.say ?? "")),
      when: initial?.when ?? left.when ?? NOW,
    };
  });
  const change = (next: Partial<Draft>) => {
    const whole = { ...draft, ...next };
    setDraft(whole);
    writePref(ORDER_KEY, JSON.stringify(whole));
  };
  const { kind, folder, aim, doneWhen, check, scope, say, when } = draft;

  // the share: what would go unused, until the person sets one themselves
  const [showTokenLimit, setShowTokenLimit] = useState(false);
  const [points, setPoints] = useState<number | null>(initial?.points ?? null);
  const [mine, setMine] = useState(false);
  const [mark, setMark] = useState<number | null>(null);
  const [minutes, setMinutes] = useState(initial?.minutes ?? 0);
  const [left, setLeft] = useState<string[]>([]);
  // one helper does a whole ask on one project for the least; tasks from Shoal are separate projects, a few at once
  const [parallelPick, setParallel] = useState<number | null>(null);
  const parallel = parallelPick ?? 1;
  const [more, setMore] = useState(false);
  const [reviewPick, setReview] = useState<Reviewer>("keeper");
  const [confirmChoice, setConfirm] = useState<boolean | null>(null);
  const confirm = confirmChoice ?? kind === "own";
  const [wake, setWake] = useState(true);

  const windows = useMemo(
    () => quotaWindows(t, quotas).filter((w) => Number.isFinite(w.line.left)),
    [t, quotas],
  );
  // who may work: a client with a plan read here or an agent of its own; where neither is known yet, the two the
  // command signs in
  const agents = linkedAgents(link);
  const known = apps.filter(
    (app) =>
      windows.some((w) => w.app === app) || agents.some((a) => a.app === app),
  );
  const offered = known.length
    ? known
    : apps.filter((app) => app === "claude" || app === "codex");
  const clients = offered.filter((app) => canWork(app) && !left.includes(app));
  const keeper = clients[0] ?? null;
  // a check alone can let work in only where there is one; a fresh helper needs a client other than the author's
  const can: Record<Reviewer, boolean> = {
    keeper: true,
    check: kind === "shoal" || check.trim() !== "",
    fresh: clients.length > 1,
  };
  const review = can[reviewPick] ? reviewPick : "keeper";

  // the window the shift is given a share of: of the lead's client, the one that will lose the most at this pace.
  // A point of a week is worth many of five hours, so what a window loses is weighed by its length; where none
  // will lose any, the longest.
  const theirs = windows.filter((w) => w.app === keeper);
  const loses = (w: QuotaWindow) =>
    usableSpare(w.line, keep, now) * (windowSpan(w.line.key) ?? 0);
  const main = theirs.reduce<QuotaWindow | null>((best, w) => {
    if (!best) return w;
    const [a, b] = [loses(best), loses(w)];
    if (a !== b) return b > a ? w : best;
    return (windowSpan(w.line.key) ?? 0) > (windowSpan(best.line.key) ?? 0)
      ? w
      : best;
  }, null);
  const used = main ? 100 - main.line.left : 0;
  const spare = main ? usableSpare(main.line, keep, now) : 0;
  const ahead = main ? forecast(main.line, now) : null;
  const allowance = kind === "shoal" && main ? (points ?? 5) : points;
  const own = allowance != null || mine || spare === 0;
  const upTo = !main
    ? null
    : allowance != null
      ? Math.min(100 - keep, used + allowance)
      : own
        ? (mark ??
          defaultUpTo(
            used,
            ahead?.kind === "unused"
              ? ahead.percent
              : ahead?.kind === "runsOut"
                ? 0
                : null,
            keep,
          ))
        : Math.min(100 - keep, used + spare);
  // another window of the same client is said only when the shift would stop on it first: little is left of it
  // before the person's own share, or at this pace it runs out
  const binding = theirs.filter(
    (w) =>
      w !== main &&
      (w.line.left - keep <= 10 || forecast(w.line, now)?.kind === "runsOut"),
  );

  const tokens = main ? 0 : Number(draft.tokens);
  const windowEnd = Date.parse(main?.line.resetsAt ?? "");
  const missingWindow = allowance != null && !(windowEnd > now);
  const badTokens =
    !Number.isSafeInteger(tokens) ||
    tokens < 0 ||
    (!main && draft.tokens !== "" && tokens === 0);
  const first = normalizeTask(draft.first, link?.site);
  const badFirst = kind === "shoal" && draft.first.trim() !== "" && !first;
  const starts =
    when.now || when.idleMinutes != null || !!when.nightly || when.beforeReset;
  const asked =
    kind === "own"
      ? [aim.trim(), say.trim()].filter(Boolean).join("\n")
      : // work from Shoal may be ordered by its scope alone: no words are put in the person's mouth
        say.trim();
  // what the order still lacks, the first thing first: a dimmed button always has its reason beside it
  const lacks = missingWindow
    ? "needWindow"
    : badTokens
      ? "badTokens"
      : badFirst
        ? "badFirst"
        : !starts
          ? "needOne"
          : !keeper
            ? "needClient"
            : kind === "own" && !folder
              ? "needFolder"
              : kind === "own" && !aim.trim()
                ? "needAim"
                : kind === "shoal" && !(paired && link)
                  ? "needPair"
                  : !main && minutes === 0 && !tokens
                    ? "needLimit"
                    : null;
  const start: ShiftStart | null =
    keeper &&
    starts &&
    !missingWindow &&
    !badFirst &&
    !badTokens &&
    (main || minutes > 0 || tokens > 0) &&
    (kind === "own" ? folder && aim.trim() : paired && link)
      ? {
          asked,
          source:
            kind === "own"
              ? {
                  kind: "own",
                  folder,
                  repo: folderName(folder),
                  check: check.trim() || null,
                  doneWhen: doneWhen.trim() || null,
                }
              : {
                  kind: "shoal",
                  site: link!.site,
                  scope,
                  first,
                  singleTask: !draft.repeat,
                  reportAs: agents.find((a) => a.app === keeper)?.login,
                },
          budget: {
            // the window given a share of, then the others of the clients at work, which stop it only at the
            // person's own share
            windows: windows
              .filter((w) => clients.includes(w.app))
              .map((w) => ({
                client: w.app,
                window: w.line.key,
                expiresAt:
                  w === main && allowance != null ? windowEnd : undefined,
                upTo: w === main && upTo != null ? upTo : 100 - keep,
              }))
              .sort((a, b) =>
                a.window === main?.line.key && a.client === main.app
                  ? -1
                  : b.window === main?.line.key && b.client === main.app
                    ? 1
                    : 0,
              ),
            minutes,
            tokens,
            parallel,
            clients,
            keeper,
            confirm,
            wake,
            review,
            when,
          },
        }
      : null;

  const choose = async () => {
    try {
      const picked = await settingsApi.pickDirectory(folder || undefined);
      if (picked) change({ folder: picked });
    } catch (e) {
      toast.error(errorText(t, e));
    }
  };

  const hand = () => {
    if (!start || busy) return;
    void act(() => shiftApi.start(start)).then((started) => {
      // what was written is handed over; where and when stay for the next order
      if (started) change({ aim: "", say: "", doneWhen: "" });
    });
  };

  const limits = (
    <div
      role="radiogroup"
      aria-label={t("shoal.shift.order.limit")}
      className="flex items-center gap-1 text-caption"
    >
      {LIMITS.map((limit) => (
        <button
          key={limit}
          type="button"
          role="radio"
          aria-checked={minutes === limit}
          onClick={() => setMinutes(limit)}
          className={cn(
            "rounded-full px-2.5 py-0.5 tabular-nums",
            minutes === limit
              ? "bg-fg-1 text-[var(--bg-app)]"
              : "text-fg-2 hover:bg-subtle",
          )}
        >
          {limit === 0 ? t("shoal.send.noBudget") : limitText(limit)}
        </button>
      ))}
    </div>
  );
  const hours = (value: string, name: string, key: "from" | "to") => (
    <select
      aria-label={name}
      value={value}
      disabled={!when.nightly}
      onClick={(event) => event.stopPropagation()}
      onChange={(event) =>
        change({
          when: {
            ...when,
            nightly: { ...(when.nightly ?? NIGHT), [key]: event.target.value },
          },
        })
      }
      className="cursor-pointer appearance-none rounded bg-transparent px-0.5 font-mono text-caption tabular-nums text-inherit hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent"
    >
      {HOURS.map((hour) => (
        <option key={hour} value={hour}>
          {hour}
        </option>
      ))}
    </select>
  );

  return (
    <div id="main-content" className="shoal-wide flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto scroll-stable">
        <div className={cn(enter(), "shoal-spare px-6 pt-1")}>
          <form
            id={formId}
            aria-label={t("shoal.shift.order.title")}
            className="min-w-0 pb-3"
            onSubmit={(event) => {
              event.preventDefault();
              hand();
            }}
          >
            <div className="divide-y divide-border">
              <Part name={t("shoal.shift.order.what")}>
                <SegmentedControl
                  size="sm"
                  aria-label={t("shoal.shift.order.what")}
                  value={kind}
                  onValueChange={(next) => change({ kind: next })}
                  items={[
                    {
                      value: "own",
                      label: t("shoal.shift.order.own"),
                      icon: Folder,
                    },
                    {
                      value: "shoal",
                      label: t("shoal.shift.order.shoal"),
                      icon: Fish,
                    },
                  ]}
                />
                {kind === "own" ? (
                  <div className="mt-2 grid grid-cols-[16px_max-content_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1.5">
                    <>
                      <Folder className="h-4 w-4 text-fg-3" strokeWidth={1.5} />
                      <span className="text-caption text-fg-2">
                        {t("shoal.shift.order.where")}
                      </span>
                      <span
                        title={folder || undefined}
                        className={cn(
                          "min-w-0 truncate font-mono text-caption",
                          folder ? "text-fg-1" : "text-fg-3",
                        )}
                      >
                        {folder
                          ? homePath(folder)
                          : t("shoal.shift.order.noFolder")}
                      </span>
                      <Button
                        type="button"
                        variant="neutral"
                        size="compact"
                        onClick={() => void choose()}
                      >
                        {t("shoal.new.choose")}
                      </Button>
                    </>
                    <Field
                      icon={Target}
                      label={t("shoal.shift.order.aim")}
                      value={aim}
                      maxLength={SAY_MAX}
                      placeholder={t("shoal.shift.order.aimHint")}
                      onChange={(event) => change({ aim: event.target.value })}
                    />
                    <Field
                      icon={Flag}
                      label={t("shoal.shift.order.doneWhen")}
                      value={doneWhen}
                      maxLength={SAY_MAX}
                      placeholder={t("shoal.shift.order.doneWhenHint")}
                      onChange={(event) =>
                        change({ doneWhen: event.target.value })
                      }
                    />
                    <Field
                      icon={CircleCheck}
                      label={t("shoal.shift.order.check")}
                      mono
                      value={check}
                      placeholder={t("shoal.shift.order.checkHint")}
                      spellCheck={false}
                      autoCapitalize="off"
                      autoCorrect="off"
                      onChange={(event) =>
                        change({ check: event.target.value })
                      }
                    />
                  </div>
                ) : !paired ? (
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2">
                    <p className="m-0 text-body text-fg-2">
                      {t("shoal.shift.order.pair")}
                    </p>
                    <Button
                      type="button"
                      variant="neutral"
                      size="compact"
                      onClick={openPairing}
                    >
                      {t("shoal.pair.open")}
                    </Button>
                  </div>
                ) : (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    <Pill
                      on={scope.length === 0}
                      onToggle={() => change({ scope: [] })}
                    >
                      {t("shoal.shift.order.scope.any")}
                    </Pill>
                    {SCOPES.map(([id, name]) => (
                      <Pill
                        key={id}
                        on={scope.includes(name)}
                        onToggle={() =>
                          change({
                            scope: scope.includes(name)
                              ? scope.filter((s) => s !== name)
                              : [...scope, name],
                          })
                        }
                      >
                        {t(`shoal.shift.order.scope.${id}`)}
                      </Pill>
                    ))}
                  </div>
                )}
              </Part>

              {kind === "shoal" && paired && (
                <Part name={t("shoal.shift.order.task")}>
                  <input
                    aria-label={t("shoal.shift.order.task")}
                    className={cn(fieldClass, "h-8")}
                    value={draft.first}
                    placeholder={t("shoal.shift.order.taskHint")}
                    onChange={(e) => change({ first: e.target.value })}
                  />
                  <label className="mt-2 flex items-center gap-2 text-caption">
                    <input
                      type="checkbox"
                      checked={draft.repeat}
                      onChange={(e) => change({ repeat: e.target.checked })}
                    />
                    {t("shoal.shift.order.repeat")}
                  </label>
                </Part>
              )}
              <Part name={t("shoal.shift.order.say")}>
                <div className="story-own [&::before]:top-[5px]">
                  <input
                    aria-label={t("shoal.shift.order.say")}
                    className={cn(fieldClass, "h-8 ps-[17px]")}
                    maxLength={SAY_MAX}
                    value={say}
                    placeholder={t(
                      kind === "own"
                        ? "shoal.shift.order.sayOwn"
                        : "shoal.shift.order.sayShoal",
                    )}
                    onChange={(event) => change({ say: event.target.value })}
                  />
                </div>
              </Part>
              <Part name={t("shoal.shift.order.howMuch")}>
                {main && kind === "shoal" && (
                  <label className="flex items-center gap-2 text-caption">
                    Coding Plan · +
                    <input
                      className={cn(fieldClass, "w-16")}
                      aria-label="Coding Plan"
                      type="number"
                      step="0.1"
                      min="0.1"
                      max="100"
                      value={allowance ?? ""}
                      placeholder="%"
                      onChange={(e) =>
                        setPoints(
                          e.target.value
                            ? Math.min(
                                100,
                                Math.max(0.1, Number(e.target.value)),
                              )
                            : null,
                        )
                      }
                    />
                    %
                  </label>
                )}
                {kind !== "shoal" && points != null && (
                  <p className="text-caption">
                    {t("shoal.shift.order.extraPoints", { points })}{" "}
                    <button type="button" onClick={() => setPoints(null)}>
                      {t("shoal.shift.order.clearPoints")}
                    </button>
                  </p>
                )}
                {!keeper ? null : !main ? (
                  // no plan is read for this client: only a time limit can bound the shift
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-0.5">
                    <span className="text-caption text-fg-2">
                      {t("shoal.shift.order.noReading")}
                    </span>
                    {limits}
                  </div>
                ) : kind === "shoal" ? (
                  <p className="mt-2 text-caption text-fg-2">
                    {main.label} · {t("quota.used", { value: used })} →{" "}
                    {t("shoal.shift.order.upTo", { percent: upTo })}
                  </p>
                ) : (
                  <>
                    <div className="flex min-w-0 items-center gap-2 text-caption">
                      <AppGlyph app={main.app} size={14} />
                      <span className="truncate text-fg-1">
                        {APP_DISPLAY_NAME[main.app]} · {main.label}
                      </span>
                      <span className="whitespace-nowrap font-mono text-badge font-normal tabular-nums text-fg-3">
                        {t("quota.used", { value: used })}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-end text-fg-3">
                        {t("shoal.shift.order.keepNote", { keep })}
                      </span>
                      {spare > 0 && (
                        <button
                          type="button"
                          aria-pressed={mine}
                          onClick={() => {
                            setPoints(null);
                            setMine(!mine);
                          }}
                          className="whitespace-nowrap rounded-full border border-border px-2.5 py-0.5 text-fg-2 transition-colors hover:border-border-strong hover:text-fg-1"
                        >
                          {t(
                            mine
                              ? "shoal.shift.order.back"
                              : "shoal.shift.order.mine",
                          )}
                        </button>
                      )}
                    </div>
                    {own ? (
                      <ShiftBar
                        className="mt-2.5"
                        before={used}
                        mark={upTo ?? used}
                        keepAt={100 - keep}
                        markLabel={t("shoal.shift.order.upTo", {
                          percent: upTo,
                        })}
                        keepLabel={t("shoal.spare.keepShort", { keep })}
                        markName={t("shoal.shift.order.markName", {
                          client: APP_DISPLAY_NAME[main.app],
                          window: main.label,
                        })}
                        onMark={(n) => {
                          setPoints(null);
                          setMark(n);
                        }}
                      />
                    ) : (
                      <SpareBar
                        className="mt-2.5"
                        used={used}
                        unused={spare + keep}
                        keepAt={100 - keep}
                        label={t("shoal.shift.order.spare", {
                          share: shareText(spare),
                          quota: quotaName(t, main.line.key),
                        })}
                      />
                    )}
                    {spare === 0 && (
                      <p className="m-0 mt-0.5 text-caption text-fg-3">
                        {t("shoal.shift.order.noSpare")}
                      </p>
                    )}
                    {binding.map((w) => (
                      <p
                        key={w.line.key}
                        className="m-0 mt-0.5 text-caption text-sand-text"
                      >
                        {t("shoal.shift.order.binds", {
                          window: w.label,
                          left: w.line.left,
                        })}
                      </p>
                    ))}
                  </>
                )}
                {!main && (
                  <details
                    className="mt-3 text-caption"
                    onToggle={(e) => setShowTokenLimit(e.currentTarget.open)}
                  >
                    <summary>
                      {t("shoal.shift.order.tokenLimit")}
                      {draft.tokens &&
                        ` · ${Number(draft.tokens).toLocaleString()}`}
                    </summary>
                    {showTokenLimit && (
                      <input
                        type="range"
                        min="0"
                        max="81"
                        step="1"
                        aria-label={t("shoal.shift.order.tokenLimit")}
                        value={
                          draft.tokens
                            ? Math.max(
                                1,
                                Math.round(
                                  Math.log10(Number(draft.tokens)) * 10,
                                ) + 1,
                              )
                            : 0
                        }
                        onChange={(e) =>
                          change({
                            tokens:
                              e.target.value === "0"
                                ? ""
                                : String(
                                    Math.round(
                                      10 ** ((Number(e.target.value) - 1) / 10),
                                    ),
                                  ),
                          })
                        }
                      />
                    )}
                    <p>{t("shoal.shift.order.tokenHint")}</p>
                  </details>
                )}
              </Part>

              <Part name={t("shoal.shift.order.when")}>
                <div className="flex flex-wrap gap-1.5">
                  <Pill
                    on={when.now}
                    onToggle={() =>
                      change({ when: { ...when, now: !when.now } })
                    }
                  >
                    {t("shoal.shift.order.now")}
                  </Pill>
                  <Pill
                    on={when.idleMinutes != null}
                    onToggle={() =>
                      change({
                        when: {
                          ...when,
                          idleMinutes:
                            when.idleMinutes == null ? IDLE_MINUTES : null,
                        },
                      })
                    }
                  >
                    {t("shoal.shift.order.idle", {
                      minutes: when.idleMinutes ?? IDLE_MINUTES,
                    })}
                  </Pill>
                  {/* the hours are fields of their own beside the pill's name, so that a pill holds no control */}
                  <span
                    className={cn(
                      "inline-flex min-h-7 items-center gap-1 rounded-full border ps-0 pe-2 text-body transition-colors",
                      when.nightly
                        ? "border-fg-1 text-fg-1"
                        : "border-border text-fg-3",
                    )}
                  >
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={!!when.nightly}
                      onClick={() =>
                        change({
                          when: {
                            ...when,
                            nightly: when.nightly ? null : NIGHT,
                          },
                        })
                      }
                      className="min-h-7 rounded-full pe-0.5 ps-3"
                    >
                      {t("shoal.shift.order.nightly")}
                    </button>
                    {hours(
                      (when.nightly ?? NIGHT).from,
                      t("shoal.shift.order.nightFrom"),
                      "from",
                    )}
                    <span aria-hidden="true">–</span>
                    {hours(
                      (when.nightly ?? NIGHT).to,
                      t("shoal.shift.order.nightTo"),
                      "to",
                    )}
                  </span>
                  <Pill
                    on={when.beforeReset}
                    onToggle={() =>
                      change({
                        when: { ...when, beforeReset: !when.beforeReset },
                      })
                    }
                  >
                    {t("shoal.shift.order.beforeReset")}
                  </Pill>
                </div>
              </Part>

              <Part name={t("shoal.shift.order.who")}>
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
                  <div className="flex flex-wrap gap-1.5">
                    {offered.map((app) => {
                      const name =
                        agents.find((agent) => agent.app === app)?.login ??
                        APP_DISPLAY_NAME[app];
                      return (
                        <Pill
                          key={app}
                          on={clients.includes(app)}
                          disabled={!canWork(app)}
                          onToggle={() =>
                            setLeft(
                              left.includes(app)
                                ? left.filter((a) => a !== app)
                                : [...left, app],
                            )
                          }
                        >
                          <AppGlyph
                            app={app}
                            size={13}
                            className={canWork(app) ? undefined : "opacity-60"}
                          />
                          {name}
                          {!canWork(app) && (
                            <span className="text-caption">
                              {t("shoal.shift.order.later")}
                            </span>
                          )}
                        </Pill>
                      );
                    })}
                  </div>
                  <span className="flex items-center gap-2 text-caption text-fg-2">
                    {t("shoal.shift.order.atOnce")}
                    <span className="inline-flex h-6 items-center rounded-full border border-border">
                      <button
                        type="button"
                        aria-label={t("shoal.shift.order.fewer")}
                        disabled={parallel <= 1}
                        onClick={() => setParallel(parallel - 1)}
                        className="flex h-6 w-6 items-center justify-center rounded-full text-fg-2 hover:text-fg-1 disabled:opacity-35"
                      >
                        <Minus className="h-3 w-3" />
                      </button>
                      <span className="min-w-[2ch] text-center font-mono tabular-nums text-fg-1">
                        {parallel}
                      </span>
                      <button
                        type="button"
                        aria-label={t("shoal.shift.order.more1")}
                        disabled={parallel >= MOST_AT_ONCE}
                        onClick={() => setParallel(parallel + 1)}
                        className="flex h-6 w-6 items-center justify-center rounded-full text-fg-2 hover:text-fg-1 disabled:opacity-35"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    </span>
                  </span>
                </div>
                <p className="m-0 mt-1.5 text-caption text-fg-3">
                  {t(
                    kind === "shoal"
                      ? "shoal.shift.order.atOnceShoal"
                      : parallel === 1
                        ? "shoal.shift.order.atOnceOne"
                        : "shoal.shift.order.atOnceMore",
                  )}
                </p>
              </Part>

              <Part name={t("shoal.shift.order.more")}>
                <button
                  type="button"
                  aria-expanded={more}
                  onClick={() => setMore(!more)}
                  className="flex min-h-7 w-full items-center gap-1.5 text-start text-caption text-fg-3 transition-colors hover:text-fg-1"
                >
                  <ChevronRight
                    className={cn(
                      "h-3.5 w-3.5 shrink-0 transition-transform duration-[var(--shoal-fast)]",
                      more && "rotate-90",
                    )}
                    strokeWidth={1.5}
                  />
                  <span className="sr-only">{t("shoal.shift.order.more")}</span>
                  {/* closed, the row still says what holds */}
                  {[
                    t(
                      `shoal.shift.review.by.${kind === "shoal" ? "site" : review}`,
                    ),
                    t(
                      confirm
                        ? "shoal.shift.order.confirmOn"
                        : "shoal.shift.order.confirmOff",
                    ),
                    t(
                      wake
                        ? "shoal.shift.order.wakeOn"
                        : "shoal.shift.order.wakeOff",
                    ),
                    main &&
                      (minutes
                        ? t("shoal.shift.order.limitOf", {
                            time: countdown(minutes * 60_000),
                          })
                        : t("shoal.shift.order.limitNone")),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </button>
                {more && (
                  <div className="space-y-2.5 pb-1 pt-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-caption">
                      <span className="text-fg-2">
                        {t("shoal.shift.order.verifies")}
                      </span>
                      {kind === "shoal" ? (
                        // each project's own maintainers verify what is delivered to it: nothing to choose here
                        <span className="min-w-0 text-fg-3">
                          {t("shoal.shift.review.means.site")}
                        </span>
                      ) : (
                        <>
                          <SegmentedControl
                            size="sm"
                            aria-label={t("shoal.shift.order.verifies")}
                            value={review}
                            onValueChange={setReview}
                            items={REVIEWERS.map((who) => ({
                              value: who,
                              label: t(`shoal.shift.review.who.${who}`),
                              disabled: !can[who],
                            }))}
                          />
                          <span className="min-w-0 text-fg-3">
                            {t(`shoal.shift.review.means.${review}`)}
                          </span>
                        </>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-7 gap-y-2">
                      <label className="flex cursor-pointer items-center gap-2.5 text-body text-fg-1">
                        <Switch
                          size="sm"
                          checked={confirm}
                          onCheckedChange={setConfirm}
                        />
                        {t("shoal.shift.order.confirm")}
                      </label>
                      <label className="flex cursor-pointer items-center gap-2.5 text-body text-fg-1">
                        <Switch
                          size="sm"
                          checked={wake}
                          onCheckedChange={setWake}
                        />
                        {t("shoal.shift.order.wake")}
                      </label>
                      {main && (
                        <span className="flex items-center gap-2 text-caption text-fg-2">
                          {t("shoal.shift.order.limit")}
                          {limits}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </Part>

              <Part name={t("shoal.shift.order.reported")}>
                <p className="m-0 pt-[3px] text-caption text-fg-2">
                  {t("shoal.shift.order.reportedValue")}
                </p>
              </Part>
              <Part name={t("shoal.shift.order.stops")}>
                <p className="m-0 pt-[3px] text-caption text-fg-2">
                  {t("shoal.shift.order.stopsValue")}
                </p>
              </Part>
            </div>
          </form>
          {children && <aside className="shoal-spare-side">{children}</aside>}
        </div>
      </div>
      {/* the one action stays in sight under the order, which scrolls above it: nothing is ever behind the bar */}
      <div className="shrink-0 border-t border-border">
        <div className="shoal-spare py-3 pe-8 ps-6">
          <div className="flex min-w-0 items-center gap-3">
            <span className="min-w-0 flex-1 text-caption text-fg-3">
              {lacks
                ? t(`shoal.shift.order.${lacks}`)
                : t(
                    // with "now" off the plan still comes now, where it is shown first: the work waits for its time
                    when.now
                      ? confirm
                        ? "shoal.shift.order.thenConfirm"
                        : "shoal.shift.order.thenStarts"
                      : confirm
                        ? "shoal.shift.order.thenArmedConfirm"
                        : "shoal.shift.order.thenArmed",
                  )}
            </span>
            <Button
              type="submit"
              form={formId}
              variant="solid"
              size="regular"
              disabled={!start || busy}
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              {t("shoal.shift.order.hand")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
