import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { teamApi, teamView, type SignInAsked } from "@/lib/api/team";

export const personKey = ["team", "person"] as const;
export const meKey = ["team", "me"] as const;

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
  });
}

/**
 * Signing the app in as its person: a code to show, then asking every few seconds whether it was approved in the
 * browser. `start` asks for a code; the hook stops asking once it is answered or lapses.
 */
export function useSignIn() {
  const qc = useQueryClient();
  const [asked, setAsked] = useState<SignInAsked | null>(null);
  const [state, setState] = useState<"idle" | "waiting" | "declined" | "lapsed" | "failed">("idle");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!asked) return;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      try {
        const a = await teamApi.signInPoll();
        if (stop) return;
        if (a.state === "pending") return void setTimeout(tick, 3000);
        setAsked(null);
        if (a.state === "approved") {
          setState("idle");
          await qc.invalidateQueries({ queryKey: ["team"] });
        } else setState(a.state);
      } catch (e) {
        setAsked(null);
        setState("failed");
        setError(String(e));
      }
    };
    const first = setTimeout(tick, 3000);
    return () => {
      stop = true;
      clearTimeout(first);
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
      setError(String(e));
      return null;
    }
  };
  const cancel = () => {
    setAsked(null);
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
