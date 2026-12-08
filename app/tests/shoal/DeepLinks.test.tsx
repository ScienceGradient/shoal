import {
  act,
  fireEvent,
  render as draw,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import i18n from "i18next";
import { DeepLinks } from "@/shoal/DeepLinks";
import {
  isPaired,
  takePendingSend,
  useLinkChanges,
  usePendingSend,
  useShoalLink,
} from "@/shoal/link";
import { toast } from "@/lib/toast";
import { emitTauriEvent } from "../msw/tauriMocks";
import { server } from "../msw/server";
import { peekPendingDeepLink, setPendingDeepLink } from "../msw/state";
import { createTestQueryClient } from "../utils/testQueryClient";

const TAURI = "http://tauri.local";

// who the command signed in, as the shell reads its files: nobody until `signIn`
let agents: unknown[] = [];
const signIn = () => {
  agents = [
    {
      login: "bo-codex",
      app: "codex",
      client: "Codex",
      kit: "codex",
      workspace: "/Users/ada/Shoal",
      key: true,
    },
  ];
};
beforeEach(() => {
  agents = [];
  server.use(
    http.post(`${TAURI}/shoal_link`, () =>
      HttpResponse.json({
        site: "https://shoal.club",
        device: "mbp",
        operator: "bo",
        agents,
      }),
    ),
  );
});

const render = (page: ReactElement) =>
  draw(
    <QueryClientProvider client={createTestQueryClient()}>
      {page}
    </QueryClientProvider>,
  );

// the page was told that a task waits for it
const parked = () =>
  new Promise<void>((settle) =>
    window.addEventListener("shoal:send", () => settle(), { once: true }),
  );

// as the shell holds a task link: which hand-over it is, the person's own words from the site, the client it names,
// and the link itself, for the sheet's check
const send = (number: number) => ({
  kind: "send",
  site: "https://shoal.club",
  repository: "ada/tsp-heuristics",
  number,
  client: "codex",
  url: `shoal://v1/send?site=https://shoal.club&repo=ada/tsp-heuristics&issue=${number}&kind=review&say=tell%20me%20first&client=codex`,
  hand: "review",
  say: "tell me first",
});
const bad = (url: string) => ({ kind: "error", url, error: "not a send link" });

// the backend holds the link, then tells the page to come for it
const deliver = (link: unknown) => {
  setPendingDeepLink(link);
  emitTauriEvent("deeplink-pending", null);
};

describe("the shoal:// links the page takes", () => {
  afterEach(() => {
    takePendingSend();
    vi.restoreAllMocks();
  });

  it("requires local confirmation before starting a managed task with the selected words", async () => {
    signIn();
    const start = vi.fn(() => HttpResponse.json({ id: "test" }));
    server.use(
      http.post(`${TAURI}/shift_start`, async ({ request }) => {
        expect(await request.json()).toMatchObject({
          asked: "review #36, then another PR",
          budget: { minutes: 75 },
          source: { managed: { login: "bo-codex", repeat: true } },
        });
        return start();
      }),
    );
    const started = vi.fn();
    render(<DeepLinks onStarted={started} />);
    const draft = {
      site: "https://shoal.club",
      operator: "bo",
      agent: "bo-codex",
      words: "review #36, then another PR",
      repeat: true,
    };
    act(() => deliver({ kind: "order", draft: JSON.stringify(draft) }));
    await screen.findByText(draft.words);
    const slider = screen.getByRole("slider");
    expect(slider).toHaveValue("60");
    fireEvent.change(slider, { target: { value: "75" } });
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("shoal.shift.managed.start") }),
    );
    await waitFor(() => expect(started).toHaveBeenCalledOnce());
    expect(start).toHaveBeenCalledOnce();
  });

  it("rejects a handoff for another operator", async () => {
    signIn();
    const said = vi.spyOn(toast, "error");
    render(<DeepLinks />);
    act(() =>
      deliver({
        kind: "order",
        draft: JSON.stringify({
          site: "https://shoal.club",
          operator: "mei",
          agent: "",
          repeat: true,
          words: "private task",
        }),
      }),
    );
    await waitFor(() => expect(said).toHaveBeenCalled());
    expect(screen.queryByText("private task")).toBeNull();
  });

  it("parks a task sent from the site for the spare page, and clears it once that page took it", async () => {
    render(<DeepLinks />);
    const waits = parked();
    act(() => deliver(send(41)));
    // it waits for the page: the backend still holds it
    await waits;
    expect(peekPendingDeepLink()).not.toBeNull();
    expect(takePendingSend()).toEqual(send(41));
    await waitFor(() => expect(peekPendingDeepLink()).toBeNull());
  });

  it("does not hold a newer link behind a task sent from the site that no page has taken yet", async () => {
    const said = vi.spyOn(toast, "error");
    render(<DeepLinks />);
    // a send link: it waits for the spare page, which is not open here
    act(() => deliver(send(41)));
    await new Promise((settle) => setTimeout(settle, 20));
    // another link comes meanwhile: it is handled, not queued behind the send
    act(() => deliver(bad("shoal://v1/import?resource=provider")));
    await waitFor(() => expect(said).toHaveBeenCalledTimes(1));
    // the send stays parked for the spare page
    expect(takePendingSend()).toEqual(send(41));
  });

  it("takes a link that arrived before it mounted (cold start)", async () => {
    setPendingDeepLink(send(7));
    render(<DeepLinks />);
    await waitFor(() => expect(takePendingSend()).toEqual(send(7)));
  });

  it("says a link it cannot read is one that can't send a task, and keeps the message up", async () => {
    const said = vi.spyOn(toast, "error");
    setPendingDeepLink(bad("shoal://v1/send?repo=nope"));
    render(<DeepLinks />);
    await waitFor(() =>
      expect(said).toHaveBeenCalledWith(
        "shoal.send.badLink",
        expect.objectContaining({ duration: Infinity, closeButton: true }),
      ),
    );
    await waitFor(() => expect(peekPendingDeepLink()).toBeNull());
  });

  describe("when processing is interrupted after the link was read", () => {
    // holds the read's answer halfway: `hit` once the request arrived, `release` to let the answer go
    const holdPeek = () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let markHit!: () => void;
      const hit = new Promise<void>((resolve) => (markHit = resolve));
      server.use(
        http.post("http://tauri.local/peek_pending_deeplink", async () => {
          const entry = peekPendingDeepLink();
          markHit();
          await gate;
          return HttpResponse.json(entry);
        }),
      );
      return { hit, release };
    };

    afterEach(async () => {
      await act(async () => {
        await i18n.changeLanguage("zh");
      });
    });

    it("still handles the link when the language changes mid-read", async () => {
      // the language is corrected at startup, which replaces t: an effect rebuilt with it would drop the link
      const said = vi.spyOn(toast, "error");
      setPendingDeepLink(bad("shoal://v1/send"));
      const { hit, release } = holdPeek();

      render(<DeepLinks />);
      await hit;
      await act(async () => {
        await i18n.changeLanguage("en");
      });
      release();

      await waitFor(() => expect(said).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(peekPendingDeepLink()).toBeNull());
    });

    it("keeps the link for the next mount when unmounted mid-read", async () => {
      // the window is destroyed and rebuilt: the old instance read it but did not show it
      const said = vi.spyOn(toast, "error");
      setPendingDeepLink(bad("shoal://v1/send"));
      const { hit, release } = holdPeek();

      const first = render(<DeepLinks />);
      await hit;
      first.unmount();
      release();
      server.resetHandlers();

      expect(peekPendingDeepLink()).not.toBeNull();
      expect(said).not.toHaveBeenCalled();
      render(<DeepLinks />);

      await waitFor(() => expect(said).toHaveBeenCalledTimes(1));
    });

    it("does not let a late read of an older link replace a newer one", async () => {
      // A's read answers late and B arrives meanwhile. Read in parallel, B would be parked and cleared first, then
      // A's late answer would be parked in its place: B gone from the page and from the backend
      setPendingDeepLink(send(1));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let markHit!: () => void;
      const hit = new Promise<void>((resolve) => (markHit = resolve));
      let calls = 0;
      server.use(
        http.post("http://tauri.local/peek_pending_deeplink", async () => {
          const entry = peekPendingDeepLink();
          if (++calls === 1) {
            markHit();
            await gate;
          }
          return HttpResponse.json(entry);
        }),
      );

      render(<DeepLinks />);
      await hit;
      act(() => deliver(send(2)));
      // time for a parallel read, if there were one, to finish
      await new Promise((resolve) => setTimeout(resolve, 30));
      release();

      // each in its turn: the older one, then the newer one
      await waitFor(() => expect(takePendingSend()).toEqual(send(1)));
      await waitFor(() => expect(takePendingSend()).toEqual(send(2)));
      await waitFor(() => expect(peekPendingDeepLink()).toBeNull());
    });
  });
});

describe("who is signed in here, read again", () => {
  afterEach(() => {
    act(() => {
      takePendingSend();
    });
  });

  // as the spare page decides between the task's sheet and the offer to connect
  const seen: string[] = [];
  function Spare() {
    const { data: link, isFetched } = useShoalLink();
    const sent = usePendingSend();
    const state = !isFetched
      ? "reading"
      : !sent
        ? "nothing sent"
        : isPaired(link)
          ? "sheet"
          : "connect";
    seen.push(state);
    return <p>{state}</p>;
  }

  it("before a task sent from the site is handed on: a computer signed in at a terminal gets its sheet", async () => {
    seen.length = 0;
    render(
      <>
        <DeepLinks />
        <Spare />
      </>,
    );
    // the page read that nobody is signed in, and keeps that for a minute
    expect(await screen.findByText("nothing sent")).toBeInTheDocument();
    // `shoal login` in a terminal, then "Send from Shoal Workbench" on the web
    signIn();
    const waits = parked();
    await act(async () => {
      deliver(send(41));
      await waits;
    });
    expect(await screen.findByText("sheet")).toBeInTheDocument();
    expect(seen).not.toContain("connect");
  });

  it("when the shell says it changed under the app", async () => {
    function Watch() {
      useLinkChanges();
      const { data: link } = useShoalLink();
      return <p>{isPaired(link) ? "connected" : "not connected"}</p>;
    }
    render(<Watch />);
    expect(await screen.findByText("not connected")).toBeInTheDocument();
    signIn();
    act(() => emitTauriEvent("shoal-link-changed", null));
    expect(await screen.findByText("connected")).toBeInTheDocument();
  });
});
