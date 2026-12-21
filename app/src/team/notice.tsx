import { X } from "lucide-react";
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

/**
 * What the Team tab has to say about something the person did (a file opened or saved, a session shared, an error),
 * on a line under its header. The app's toasts are drawn at the window's foot, under the site's pages, where they
 * would not be seen. One at a time; it goes by itself, an error after longer.
 */
type Said = { text: string; bad: boolean; n: number };

let said: Said | null = null;
let count = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const heard = new Set<() => void>();
const changed = () => heard.forEach((f) => f());

export function tell(text: string, bad = false) {
  said = { text, bad, n: ++count };
  clearTimeout(timer);
  timer = setTimeout(clearTold, bad ? 10_000 : 5_000);
  changed();
}

export function clearTold() {
  clearTimeout(timer);
  said = null;
  changed();
}

const subscribe = (f: () => void) => {
  heard.add(f);
  return () => void heard.delete(f);
};

export function Told() {
  const { t } = useTranslation();
  const now = useSyncExternalStore(subscribe, () => said);
  if (!now) return null;
  return (
    <div
      key={now.n}
      role={now.bad ? "alert" : "status"}
      className={`flex items-center gap-2 border-b border-border px-5 py-1.5 text-[12px] ${now.bad ? "text-danger" : "text-fg-2"}`}
    >
      <span className="min-w-0 flex-1">{now.text}</span>
      <button type="button" className="rounded p-0.5 text-fg-3 hover:bg-subtle" aria-label={t("team.told.close")} onClick={clearTold}>
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
