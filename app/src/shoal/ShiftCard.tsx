import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  Copy,
  Download,
  RectangleHorizontal,
  RectangleVertical,
} from "lucide-react";
import type { AppId } from "@/lib/api";
import { APP_DISPLAY_NAME } from "@/components/shell/AppGlyph";
import { getIcon } from "@/icons/extracted";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { homePath } from "./agents";
import depth from "./img/depth.jpg";
import haze from "./img/haze-dawn.jpg";
import { linkedAgents, useShoalLink } from "./link";
import { readPref } from "./prefs";
import { shiftApi, shiftErrorText, type Shift } from "./shift";
import {
  CARD_IDEAS,
  CARD_SHAPES,
  CARD_SIZE,
  cardName,
  drawShiftCard,
  type CardIdea,
  type CardOptions,
  type CardShape,
} from "./shiftCardDraw";

/** The idea a card is drawn in: the slip, after the person's own picture */
export const CARD_IDEA: CardIdea = "slip";
/** Where a development build reads another idea from, for the comparison shots */
export const CARD_IDEA_KEY = "shoal-workbench-shift-card";
function cardIdea(): CardIdea {
  const raw = import.meta.env.DEV ? readPref(CARD_IDEA_KEY) : null;
  return CARD_IDEAS.includes(raw as CardIdea) ? (raw as CardIdea) : CARD_IDEA;
}

const load = (src: string) =>
  new Promise<HTMLImageElement | null>((done) => {
    const image = new Image();
    image.onload = () => done(image);
    image.onerror = () => done(null);
    image.src = src;
  });

/** The pictures a card is drawn on: the site's water, the haze, and the mark of the client that worked */
export async function loadCardImages(
  app: string,
): Promise<NonNullable<CardOptions["images"]>> {
  const icon = getIcon(app === "codex" ? "openai" : app);
  const [ground, hazeImage, face] = await Promise.all([
    load(depth),
    load(haze),
    icon
      ? load(
          `data:image/svg+xml,${encodeURIComponent(icon.replace(/1em/g, "64"))}`,
        )
      : null,
    // a card measures its words as it draws: the typefaces it is set in are there first
    ...[
      "300 88px Outfit",
      '400 21px "Google Sans Flex"',
      '400 21px "Google Sans Code"',
    ].map((font) => document.fonts?.load(font).catch(() => null)),
  ]);
  return { ground, haze: hazeImage, face };
}

/**
 * A shift's card beside its summary: the picture small, a switch that keeps the pieces' names off it, its shape, and
 * what to do with it: copy it as a picture, or save it. While the design is being chosen (development builds), also
 * which of the four ideas it is drawn in.
 */
export function ShiftCard({
  shift,
  className,
}: {
  shift: Shift;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const { data: link } = useShoalLink();
  const canvas = useRef<HTMLCanvasElement>(null);
  const idea = cardIdea();
  const [shape, setShape] = useState<CardShape>("wide");
  // an own project may be private: its pieces' names go on the card only when the person says so
  const [names, setNames] = useState(shift.source.kind === "shoal");
  const [images, setImages] = useState<CardOptions["images"]>();
  const [busy, setBusy] = useState(false);
  // where the last picture saved went
  const [saved, setSaved] = useState<string | null>(null);
  const app = shift.budget.keeper;
  useEffect(() => {
    let live = true;
    void loadCardImages(app).then((loaded) => live && setImages(loaded));
    return () => {
      live = false;
    };
  }, [app]);

  const options: CardOptions = {
    idea,
    shape,
    lang: i18n.language.startsWith("zh") ? "zh" : "en",
    names,
    person: link?.operator,
    site: link?.site,
    agent:
      linkedAgents(link).find((agent) => agent.app === app)?.login ??
      APP_DISPLAY_NAME[app as AppId] ??
      app,
    device: link?.device,
    images,
  };
  const drawn = JSON.stringify({ ...options, images: Boolean(images) });
  useEffect(() => {
    if (canvas.current) drawShiftCard(canvas.current, shift, options);
    // `drawn` is the options by value
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shift, drawn]);

  const act = async (work: () => Promise<string>) => {
    setBusy(true);
    try {
      toast.success(await work());
    } catch (e) {
      toast.error(shiftErrorText(t, e));
    } finally {
      setBusy(false);
    }
  };
  const copy = () =>
    act(async () => {
      const blob = await new Promise<Blob | null>((done) =>
        canvas.current!.toBlob(done, "image/png"),
      );
      if (!blob) throw new Error("no picture");
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": blob }),
      ]);
      return t("shoal.shift.card.copied");
    });
  const save = () =>
    act(async () => {
      const { path } = await shiftApi.saveCard(
        shift.id,
        cardName(shift, options),
        // the picture as base64, without the address's head
        canvas.current!.toDataURL("image/png").split(",")[1],
      );
      setSaved(path);
      return t("shoal.shift.card.saved", { path });
    });

  const [width, height] = CARD_SIZE[shape];
  const quiet =
    "inline-flex h-7 items-center gap-1.5 rounded-control px-1.5 text-caption text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1 disabled:opacity-40";
  return (
    <section
      aria-label={t("shoal.shift.card.title")}
      className={cn("min-w-0", className)}
    >
      {/* the card large: it is what a shift leaves to keep */}
      <canvas
        ref={canvas}
        role="img"
        aria-label={t("shoal.shift.card.title")}
        className="block h-auto w-full rounded-[8px] shadow-[0_0_0_1px_var(--border),0_10px_30px_-18px_rgba(14,44,51,.5)]"
        style={{
          aspectRatio: `${width} / ${height}`,
          maxWidth: shape === "tall" ? 380 : 560,
        }}
      />
      {/* one quiet line under it: its shape, whether the pieces are named, and what to do with it */}
      <div
        className="mt-2.5 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1"
        style={{ maxWidth: 560 }}
      >
        <span
          role="group"
          aria-label={t("shoal.shift.card.shape")}
          className="flex items-center"
        >
          {CARD_SHAPES.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={shape === value}
              aria-label={t(`shoal.shift.card.${value}`)}
              title={t(`shoal.shift.card.${value}`)}
              onClick={() => setShape(value)}
              className={cn(
                "grid h-7 w-7 place-items-center rounded-control transition-colors hover:bg-subtle",
                shape === value ? "text-fg-1" : "text-fg-3",
              )}
            >
              {value === "wide" ? (
                <RectangleHorizontal className="h-4 w-4" strokeWidth={1.5} />
              ) : (
                <RectangleVertical className="h-4 w-4" strokeWidth={1.5} />
              )}
            </button>
          ))}
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={names}
          onClick={() => setNames(!names)}
          className={cn(quiet, names ? "text-fg-1" : "text-fg-3")}
        >
          <Check
            className={cn("h-3.5 w-3.5", !names && "opacity-0")}
            strokeWidth={2}
          />
          {t("shoal.shift.card.names")}
        </button>
        <span className="flex-1" />
        <button
          type="button"
          disabled={busy}
          onClick={() => void save()}
          className={quiet}
        >
          <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
          {t("shoal.shift.card.save")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void copy()}
          className={quiet}
        >
          <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
          {t("shoal.shift.card.copy")}
        </button>
      </div>
      {saved && (
        <p
          role="status"
          className="m-0 mt-1 select-text break-all font-mono text-badge font-normal text-fg-2"
        >
          {t("shoal.shift.card.saved", { path: homePath(saved) })}
        </p>
      )}
    </section>
  );
}
