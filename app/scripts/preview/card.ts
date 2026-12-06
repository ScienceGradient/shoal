// A shift's card alone, at its own size, for the design renders: `&card=<idea>.<shape>` (and `&names=0` to keep the
// pieces' names off it) draws the card of the scene's shift over the page, at half its pixels on a screen of two
// to one, so that a shot of the window is the card as it is saved.

import { loadCardImages } from "../../src/shoal/ShiftCard";
import {
  CARD_SIZE,
  drawShiftCard,
  type CardIdea,
  type CardShape,
} from "../../src/shoal/shiftCardDraw";
import { LINK, shown } from "./fixtures";

const query = new URLSearchParams(location.search);
const card = query.get("card");
const whole = shown();
// `&short=1`: the shortest shift there is, as a metered key gives it: one piece, and no window read
const shift =
  whole && query.has("short")
    ? {
        ...whole,
        board: whole.board.slice(0, 1),
        spent: { ...whole.spent, windows: [] },
      }
    : whole;
if (card && shift) {
  const [idea, shape] = card.split(".") as [CardIdea, CardShape];
  const [width, height] = CARD_SIZE[shape];
  const canvas = document.createElement("canvas");
  Object.assign(canvas.style, {
    position: "fixed",
    inset: "0",
    zIndex: "99999",
    width: `${width / 2}px`,
    height: `${height / 2}px`,
  });
  document.body.append(canvas);
  void loadCardImages(shift.budget.keeper).then((images) =>
    drawShiftCard(canvas, shift, {
      idea,
      shape,
      lang: query.get("lang") === "zh" ? "zh" : "en",
      names: query.get("names") !== "0",
      person: LINK.operator,
      site: LINK.site,
      agent: LINK.agents[0].login,
      device: LINK.device,
      now: Date.now(),
      images,
    }),
  );
}
