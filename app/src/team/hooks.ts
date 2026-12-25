import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { teamApi, teamView, type SignInAsked } from "@/lib/api/team";
import { errorText } from "@/shoal/errors";

export const personKey = ["team", "person"] as const;
export const meKey = ["team", "me"] as const;
/** How often a sign-in asks whether its person approved it */
const POLL_MS = 3000;

/** What went wrong, for a line that is shown while the site is asked again: that it cannot be reached, without how the request failed */
export function siteErrorText(t: TFunction, error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const site = /^shoal\.errors\.unreachable \{.*"site":"([^"]+)"/.exec(text)?.[1];
  return site ? t("team.offline", { site }) : errorText(t, error);
}

/** Who the app is signed in as on this computer's site */
export function usePerson() {
  return useQuery({ queryKey: personKey, queryFn: teamApi.person, staleTime: 60_000 });
}

/** The person, their team spaces and each space's agents; a session the site ended sends the page back to signing in */
export function useMe(enabled: boolean) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: meKey,
    queryFn: async () => {
      const me = await teamApi.me();
      if (!me) await qc.invalidateQueries({ queryKey: personKey });
      return me;
    },
    enabled,
    staleTime: 60_000,
    retry: 1,
    // a site that did not answer is asked again until it does: the tab comes back by itself
    refetchInterval: ({ state }) => (state.status === "error" ? 5000 : false),
  });
}

/**
 * Signing the app in as its person: a code to show, then asking every few seconds whether it was approved in the
 * browser. `start` asks for a code; the hook stops asking once it is answered or lapses. A look that fails (the
 * network blinked) says so and asks again: the code is good for fifteen minutes, and the person may have approved it.
 */
export function useSignIn() {
  const { t } = useTranslation();
  const say = useRef(t);
  say.current = t;
  const qc = useQueryClient();
  const [asked, setAsked] = useState<SignInAsked | null>(null);
  const [state, setState] = useState<"idle" | "waiting" | "declined" | "lapsed" | "failed">("idle");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!asked) return;
    let stop = false;
    let timer = 0;
    const tick = async () => {
      try {
        const a = await teamApi.signInPoll();
        if (stop) return;
        setError(null);
        if (a.state === "pending") {
          timer = window.setTimeout(tick, POLL_MS);
          return;
        }
        setAsked(null);
        if (a.state === "approved") {
          setState("idle");
          await qc.invalidateQueries({ queryKey: ["team"] });
        } else setState(a.state);
      } catch (e) {
        if (stop) return;
        setError(siteErrorText(say.current, e));
        timer = window.setTimeout(tick, POLL_MS);
      }
    };
    timer = window.setTimeout(tick, POLL_MS);
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [asked, qc]);
  const start = async () => {
    setError(null);
    try {
      const a = await teamApi.signIn();
      setAsked(a);
      setState("waiting");
      return a;
    } catch (e) {
      setState("failed");
      setError(errorText(t, e));
      return null;
    }
  };
  const cancel = () => {
    setAsked(null);
    setError(null);
    setState("idle");
  };
  return { asked, state, error, start, cancel };
}

export function useSignOut() {
  const qc = useQueryClient();
  return useMutation({
    // the pages go first, with their cookie: the session they were signed in with ends next
    mutationFn: async () => {
      await teamView.close().catch(() => undefined);
      await teamApi.signOut();
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["team"] }),
  });
}
