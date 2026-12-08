import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { ShoalLink, ShoalAgent } from "@/lib/api/shoal";
import { shiftApi } from "./shift";

export interface ManagedDraft {
  site: string;
  operator: string;
  agents: ShoalAgent[];
  words: string;
  repeat: boolean;
}

export function readManagedDraft(raw: string, link: ShoalLink): ManagedDraft {
  const d = JSON.parse(raw);
  if (
    !link.operator ||
    d?.operator !== link.operator ||
    d.site !== link.site ||
    typeof d.agent !== "string" ||
    typeof d.repeat !== "boolean" ||
    typeof d.words !== "string" ||
    !d.words.trim() ||
    d.words.length > 24000
  )
    throw new Error("Invalid handoff");
  const agents = link.agents.filter(
    (a) =>
      a.key &&
      ["claude", "codex"].includes(a.app) &&
      (!d.agent || a.login === d.agent),
  );
  if (!agents.length) throw new Error("No paired agent");
  return {
    site: link.site,
    operator: link.operator,
    agents,
    words: d.words,
    repeat: d.repeat,
  };
}

export function ManagedTask({
  order,
  dismiss,
  started,
}: {
  order: ManagedDraft;
  dismiss(): void;
  started(): void;
}) {
  const { t } = useTranslation();
  const [login, setLogin] = useState(order.agents[0].login);
  const [minutes, setMinutes] = useState(60);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function start() {
    if (busy) return;
    setBusy(true);
    try {
      const client = order.agents.find((a) => a.login === login)!.app;
      await shiftApi.start({
        asked: order.words,
        source: {
          kind: "shoal",
          site: order.site,
          scope: [],
          managed: { operator: order.operator, login, repeat: order.repeat },
        },
        budget: {
          keeper: client,
          clients: [client],
          minutes,
          parallel: 1,
          tokens: 0,
          windows: [],
          confirm: false,
          wake: true,
          review: "keeper",
          when: {
            now: true,
            idleMinutes: null,
            nightly: null,
            beforeReset: false,
          },
        },
      });
      started();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) dismiss();
      }}
    >
      <DialogContent>
        <DialogTitle>{t("shoal.shift.managed.title")}</DialogTitle>
        <DialogDescription>
          {t("shoal.shift.managed.hint")}{" "}
          {order.repeat && t("shoal.shift.managed.follow")}
        </DialogDescription>
        <label>
          Agent{" "}
          <select value={login} onChange={(e) => setLogin(e.target.value)}>
            {order.agents.map((a) => (
              <option key={a.login}>{a.login}</option>
            ))}
          </select>
        </label>
        <div className="grid gap-2">
          <div className="flex items-center justify-between">
            <label htmlFor="managed-time-limit">
              {t("shoal.shift.managed.minutes")}
            </label>
            <output htmlFor="managed-time-limit" className="tabular-nums">
              {t("shoal.shift.managed.duration", { minutes })}
            </output>
          </div>
          <input
            id="managed-time-limit"
            type="range"
            min={30}
            max={120}
            step={5}
            value={minutes}
            disabled={busy}
            aria-valuetext={t("shoal.shift.managed.duration", { minutes })}
            onChange={(e) => setMinutes(e.target.valueAsNumber)}
            className="w-full accent-brand-ink"
          />
        </div>
        <pre className="max-h-56 overflow-auto whitespace-pre-wrap">
          {order.words}
        </pre>
        {error && <p role="alert">{error}</p>}
        <Button disabled={busy} onClick={start}>
          {t("shoal.shift.managed.start")}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
