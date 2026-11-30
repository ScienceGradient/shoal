// The start's two timing marks, which tell how long the window takes to open: the first frame after the first
// commit, and "ready" once nothing the window asked for at its start is still loading (or after 4.8 s,
// loaded or not). Sent once a start, whatever mounts again. The window opens straight into the app (or, on a first
// run, its first-run page): there is no opening screen in between.

import { useLayoutEffect, useRef } from "react";
import { useIsFetching } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";

const TICK = 120;
const CAP = 4800;

/** Whether the marks were sent: once a start */
let marked = false;

/** The command exists in every build */
const perfMark = (name: "first-paint" | "ready") =>
  void invoke("perf_mark", { name }).catch(() => undefined);

export function StartMarks() {
  const fetching = useIsFetching();
  const fetchingRef = useRef(fetching);
  fetchingRef.current = fetching;

  useLayoutEffect(() => {
    if (marked) return;
    marked = true;
    requestAnimationFrame(() => perfMark("first-paint"));
    const started = performance.now();
    const tick = window.setInterval(() => {
      if (fetchingRef.current !== 0 && performance.now() - started < CAP)
        return;
      window.clearInterval(tick);
      perfMark("ready");
    }, TICK);
    // Not cleared on unmount: it is mounted for the window's life, and a remount does not mark again
  }, []);

  return null;
}
