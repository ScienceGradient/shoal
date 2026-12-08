import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { CornerDownLeft } from "lucide-react";
import type { AppId } from "@/lib/api";
import { AppGlyph } from "@/components/shell/AppGlyph";
import { fieldClass } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useTick } from "./agents";
import { StateWord } from "./SessionTile";
import type { SessionState } from "./sessions";
import { shiftApi, useShiftAct, wakeLine, type Shift } from "./shift";
import { StateTrace } from "./StateTrace";
import { saidWhen } from "./TaskStory";
import { useTerminals } from "./terminal";
import { TerminalView } from "./TerminalView";
import { useTraces } from "./trace";

/** The most a sentence to the lead may be, as the send sheet's own-words box */
const SAY_MAX = 600;
/** How many of the latest lines for the lead stand under its terminal */
const LINES = 3;

const STATE: Record<Shift["keeper"]["state"], SessionState> = {
  working: "working",
  waiting: "waiting",
  idle: "idle",
  off: "ended",
};

/**
 * A sentence to the lead where its terminal is not at hand: sent as a `[person]` line, which waits for its
 * turn like every other line. Between the marks a person's words stand in.
 */
export function SayLine({
  shift,
  placeholder,
  className,
}: {
  shift: Shift;
  placeholder?: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [busy, act] = useShiftAct();
  const id = useId();
  const said = text.trim();
  return (
    <form
      className={cn("flex min-w-0 items-center gap-1.5", className)}
      onSubmit={(event) => {
        event.preventDefault();
        if (!said || busy) return;
        void act(() => shiftApi.say(shift.id, said)).then(
          (sent) => sent && setText(""),
        );
      }}
    >
      <label htmlFor={id} className="sr-only">
        {t("shoal.shift.keeper.say")}
      </label>
      <div className="story-own min-w-0 flex-1 [&::before]:top-[5px]">
        <input
          id={id}
          className={cn(fieldClass, "h-8 ps-[17px]")}
          maxLength={SAY_MAX}
          value={text}
          placeholder={placeholder ?? t("shoal.shift.keeper.say")}
          onChange={(event) => setText(event.target.value)}
        />
      </div>
      <button
        type="submit"
        disabled={!said || busy}
        aria-label={t("shoal.shift.keeper.send")}
        className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1 disabled:opacity-35"
      >
        <CornerDownLeft className="h-4 w-4" strokeWidth={1.5} />
      </button>
    </form>
  );
}

/**
 * The lines for the lead, newest first: a line typed to it stands behind the prompt's mark, as it stands in
 * the terminal above; one that still waits (the lead is at work, or waking is off) is a hollow ring and says
 * so. A person's own line is in quotation marks.
 */
function WakeLines({ shift }: { shift: Shift }) {
  const { t, i18n } = useTranslation();
  const lines = [...(shift.log ?? [])].reverse().slice(0, LINES);
  if (lines.length === 0) return null;
  return (
    <ol
      aria-label={t("shoal.shift.keeper.lines")}
      className="m-0 shrink-0 list-none border-t border-border px-4 py-1.5"
    >
      {lines.map((entry) => {
        const line = wakeLine(entry.line);
        return (
          <li
            key={`${entry.at} ${entry.line}`}
            data-sent={entry.sent}
            title={entry.line}
            className="grid min-h-[22px] grid-cols-[14px_38px_minmax(0,1fr)_auto] items-baseline gap-x-1.5 text-caption"
          >
            {entry.sent ? (
              <span aria-hidden="true" className="font-mono text-fg-3">
                ❯
              </span>
            ) : (
              <span
                aria-hidden="true"
                className="relative top-[1px] h-[7px] w-[7px] justify-self-center rounded-full border-[1.5px] border-dashed border-fg-3"
              />
            )}
            <time
              dateTime={new Date(entry.at).toISOString()}
              className="font-mono text-badge font-normal tabular-nums text-fg-3"
            >
              {saidWhen(entry.at, i18n.language)}
            </time>
            <span
              className={cn("truncate", entry.sent ? "text-fg-2" : "text-fg-3")}
            >
              {line.who === "person" ? (
                <span className="story-voice text-fg-1">{line.text}</span>
              ) : (
                <>
                  {line.kind && (
                    <span className="font-medium text-fg-1">{line.kind} </span>
                  )}
                  {line.text}
                </>
              )}
            </span>
            {!entry.sent && (
              <span className="whitespace-nowrap text-fg-3">
                {t(
                  shift.budget.wake
                    ? "shoal.shift.keeper.waits"
                    : "shoal.shift.keeper.held",
                )}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** Puts the cursor with the lead: in its terminal, or in the box that takes a sentence for it */
export function focusLead() {
  document
    .querySelector<HTMLElement>(
      "[data-shift-lead] textarea, [data-shift-lead] input[type=text], [data-shift-lead] input:not([type])",
    )
    ?.focus();
}

/**
 * The lead: one client session that plans, verifies and writes the summary. Its line says who it is and how
 * it is going, with its last half hour along its foot, and holds the switch for waking it on events; under the
 * line its terminal, live, where typing is talking to it; under the terminal the last lines sent to it. Where its
 * session is not open here, a box takes a sentence for it instead.
 */
export function ShiftKeeper({
  shift,
  className,
}: {
  shift: Shift;
  className?: string;
}) {
  const { t } = useTranslation();
  const now = useTick(30_000);
  const { data: terminals } = useTerminals();
  const traces = useTraces(terminals);
  const [busy, act] = useShiftAct();
  const { keeper } = shift;
  const session = terminals?.find((x) => x.id === keeper.terminal);
  const state = STATE[keeper.state];
  const wakeId = useId();

  return (
    <section
      aria-label={t("shoal.shift.keeper.title")}
      data-shift-lead=""
      className={cn("flex min-h-0 min-w-0 flex-col", className)}
    >
      <div
        className={cn(
          "relative shrink-0 pb-2 pe-3 ps-4 pt-2",
          keeper.state === "waiting" && "shoal-haze",
        )}
      >
        <div className="flex min-h-7 min-w-0 items-center gap-2.5">
          <AppGlyph
            app={shift.budget.keeper as AppId}
            size={18}
            badgeClassName="bg-surface"
          />
          <span className="shrink-0 text-strong text-fg-1">
            {t("shoal.shift.keeper.title")}
          </span>
          {session && (
            <span className="min-w-0 truncate font-mono text-badge font-normal text-fg-3">
              {/* its session is named "Lead · <project>": the role is said beside it already */}
              {(session.name ?? session.title).replace(/^[^·]*·\s*/, "")}
            </span>
          )}
          <span className="flex-1" />
          <span className="flex shrink-0 items-center gap-2 text-body">
            <StateWord
              state={state}
              word={
                keeper.state === "off" ? t("shoal.shift.keeper.off") : undefined
              }
            />
          </span>
        </div>
        <div className="flex min-h-6 min-w-0 items-center gap-3 ps-[30px] text-caption text-fg-3">
          <span className="min-w-0 flex-1 truncate font-mono text-badge font-normal">
            {keeper.doing}
          </span>
          {!(shift.source.kind === "shoal" && shift.source.managed) && (
            <label
              htmlFor={wakeId}
              className="flex shrink-0 cursor-pointer items-center gap-2 text-fg-2"
            >
              {t("shoal.shift.keeper.wake")}
              <Switch
                id={wakeId}
                size="sm"
                checked={shift.budget.wake}
                disabled={busy || shift.state === "ended"}
                onCheckedChange={(on) =>
                  void act(() => shiftApi.wake(shift.id, on))
                }
              />
            </label>
          )}
        </div>
        <StateTrace
          marks={(keeper.terminal ? traces.get(keeper.terminal) : null) ?? []}
          now={now}
          className="absolute inset-x-0 bottom-0"
        />
      </div>
      {session ? (
        <div className="min-h-0 min-w-0 flex-1 pe-1 ps-4 pt-2">
          <TerminalView key={session.id} id={session.id} />
        </div>
      ) : (
        <div className="min-h-0 flex-1 px-4 pt-3">
          <SayLine shift={shift} />
        </div>
      )}
      <WakeLines shift={shift} />
    </section>
  );
}
