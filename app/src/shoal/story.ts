// A task's story beside its track: what its agent said about it (the lines it left with `shoal report`), whose turn
// it is now, and what it came to once it stopped. The lines are on this computer in the command's marks, read with no
// network, and on the site, which has the ones the computer no longer keeps; the shell says when a new one is left.

import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  shoalApi,
  type JobInfo,
  type PullReview,
  type SaidLine,
  type SaidNote,
  type TaskProgress,
} from "@/lib/api/shoal";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { taskParts } from "./progress";
import type { SessionState } from "./sessions";
import { sameSessionFolder } from "./terminal";

/** The shell's word that an agent left a line (its watcher of the marks folder); the line itself is the payload */
export const SAID_EVENT = "shoal-said";

export const saidKey = ["shoal", "said"] as const;

/** A time as the site writes it (a date, or a number of seconds or of milliseconds) in ms; 0 when it says none */
export function noteTime(at: SaidNote["at"]): number {
  if (typeof at === "number") return at > 1e12 ? at : at * 1000;
  const read = at ? Date.parse(at) : NaN;
  return Number.isFinite(read) ? read : 0;
}

const words = (text: string) => text.replace(/\s+/g, " ").trim();

/** The command leaves a line here and on the site within the same moment; the two clocks may differ a little */
const SAME_LINE_MS = 120_000;

/**
 * One agent's lines on one task, newest first: what this computer keeps, then what only the site has. A line here
 * is the task's when its session was bound to it, or (bound to none) ran in the task's folder `dir`. A project
 * handed over to propose an issue for is no task a line names (`owner/repo`, with no issue): its lines are the
 * ones said in its folder, whichever issue they went on to name. The site's lines come in either order, other
 * agents' among them, and a line there may name nobody or no time. A line both have (the same words, said within
 * two minutes) is the computer's.
 */
export function mergeSaid(
  here: SaidLine[] | undefined,
  site: SaidNote[] | undefined,
  { dir, ...who }: { task: string; login: string; dir?: string },
): SaidLine[] {
  const project = !who.task.includes("#");
  const lines = (here ?? []).filter(
    (line) =>
      line.login === who.login &&
      (line.task && !project
        ? line.task === who.task
        : sameSessionFolder(line.cwd, dir)),
  );
  const kept = lines.length;
  for (const note of site ?? []) {
    if (note.by && note.by !== who.login) continue;
    const at = noteTime(note.at);
    const text = words(note.text);
    const same = lines
      .slice(0, kept)
      .some(
        (line) =>
          words(line.text) === text &&
          (!at || !line.at || Math.abs(line.at - at) <= SAME_LINE_MS),
      );
    if (text && !same) lines.push({ ...who, text: note.text.trim(), at });
  }
  return lines.sort((a, b) => b.at - a.at);
}

/**
 * What an agent said on each of these jobs, by job id, newest first. The marks answer at once for every job; the
 * site is asked for the first `fromSite` of them that name an issue (it keeps lines by issue), and again when the
 * shell says a line was left.
 */
export function useSaid(
  jobs: (JobInfo | undefined)[],
  login: string | undefined,
  fromSite = jobs.length,
): Map<string, SaidLine[]> {
  const queryClient = useQueryClient();
  useTauriEvent(SAID_EVENT, () => {
    void queryClient.invalidateQueries({ queryKey: saidKey });
  });
  const tasked = jobs.filter(
    (job): job is JobInfo => job != null && Boolean(job.task),
  );
  const enabled = Boolean(login) && tasked.length > 0;
  const { data: here } = useQuery({
    queryKey: [...saidKey, "here"],
    queryFn: shoalApi.said,
    enabled,
    staleTime: 15_000,
  });
  const asked = enabled
    ? tasked.slice(0, fromSite).filter((job) => taskParts(job.task) != null)
    : [];
  const site = useQueries({
    queries: asked.map((job) => {
      const { repository, number } = taskParts(job.task)!;
      return {
        queryKey: [...saidKey, "site", job.task, login],
        queryFn: () => shoalApi.taskSaid(repository, number, login!),
        staleTime: 5 * 60_000,
        retry: false,
      };
    }),
  });
  const out = new Map<string, SaidLine[]>();
  if (!login) return out;
  tasked.forEach((job) => {
    const lines = mergeSaid(here, site[asked.indexOf(job)]?.data, {
      task: job.task!,
      login,
      dir: job.dir,
    });
    if (lines.length) out.set(job.id, lines);
  });
  return out;
}

/** Whose turn a task is: the person's, the agent's, the check's, a reviewer's, a maintainer's, or nobody's */
export type Turn =
  | "you"
  | "agent"
  | "check"
  | "reviewer"
  | "maintainer"
  | "nobody";

export interface TurnFacts {
  /** The session's state; `ended` for a task no session is on */
  state: SessionState;
  /** What the site says of the task; undefined while it was not read */
  progress?: TaskProgress | null;
  /** Its pull request's last review that decides something */
  review?: PullReview | null;
  /** When the task's folder was last committed to, ms */
  headAt?: number | null;
}

/**
 * Whose turn a task is, from what is known. A session that waits on a question is the person's, one at work the
 * agent's, whatever else is so. Once it has stopped: nobody's when its pull request was adopted or closed; the
 * person's when nothing was delivered; the agent's after changes were asked (until it commits again) and after its
 * checks failed; the check's while it runs; then a reviewer's, and a maintainer's once it is approved. Null while
 * the site was not read.
 */
export function turnOf({
  state,
  progress,
  review,
  headAt,
}: TurnFacts): Turn | null {
  if (state === "waiting") return "you";
  if (state === "working") return "agent";
  const pull = progress?.pull;
  if (pull?.merged || pull?.closed) return "nobody";
  if (progress === undefined) return null;
  if (!pull) return "you";
  const asked = review?.state === "changes" ? noteTime(review.at) : null;
  // a commit made after the review answers it: the check and the reviewer are next again
  if (asked != null && !(asked > 0 && headAt != null && headAt > asked))
    return "agent";
  if (pull.checks === "failure") return "agent";
  if (pull.checks === "pending") return "check";
  return review?.state === "approved" ? "maintainer" : "reviewer";
}

/** A state's own word already says whose turn it is: waiting for you, at work */
export function turnShown(state: SessionState, turn: Turn | null): Turn | null {
  return (state === "waiting" && turn === "you") ||
    (state === "working" && turn === "agent")
    ? null
    : turn;
}

export const receiptKey = (login: string, job: string) =>
  ["shoal", "receipt", login, job] as const;

/** What a job came to on this computer; asked again every minute, since a session's usage is counted a while after */
export function useReceipt(
  login: string | undefined,
  job: JobInfo | undefined,
  enabled = true,
) {
  return useQuery({
    queryKey: receiptKey(login ?? "", job?.id ?? ""),
    queryFn: () => shoalApi.receipt(login!, job!.id),
    enabled: enabled && Boolean(login) && job != null,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  });
}

/**
 * Whose turn a claimed task is, for its session page. Its pull request's reviews and its folder's last commit are
 * read only while the pull request is open: before it there is nothing to review, after it nothing to wait for;
 * the folder's only once changes were asked, which is when its last commit tells whether they were answered.
 * A pull request handed over to review (the job says so; one started at a terminal is told by its pull request
 * being the task itself, by another author) is somebody else's delivery: what was delivered and checked there is
 * its author's, so once the session has stopped only "nobody's" is said, when it was adopted or closed.
 * With `ask` off nothing is asked of the site or the folder: the turn is told from what was already read (the
 * receipt, which stands where the turn is shown, says a reviewer's ask from it).
 */
export function useTurn(
  job: JobInfo | undefined,
  login: string | undefined,
  state: SessionState,
  progress: TaskProgress | undefined,
  ask = true,
): Turn | null {
  const parts = taskParts(job?.task);
  const pull = progress?.pull;
  const open = pull != null && !pull.merged && !pull.closed;
  const reviewed =
    job?.hand === "review" ||
    (pull != null &&
      pull.number === parts?.number &&
      progress?.author !== login);
  const asks = open && !reviewed && parts != null && Boolean(login);
  const { data: review } = useQuery({
    queryKey: ["shoal", "review", parts?.repository, pull?.number, login],
    queryFn: () => shoalApi.pullReview(parts!.repository, pull!.number, login!),
    enabled: asks && ask,
    staleTime: 60_000,
    refetchInterval: 120_000,
    retry: false,
  });
  const { data: receipt } = useReceipt(
    login,
    job,
    asks && ask && review?.state === "changes",
  );
  // reviews not read (yet, or the site would not say) are not taken for none: past a question, work or a failed
  // check, the turn stays unsaid
  const stopped = state !== "waiting" && state !== "working";
  if (reviewed && stopped) return open ? null : "nobody";
  if (asks && review === undefined && stopped && pull.checks !== "failure")
    return null;
  return turnOf({
    state,
    progress,
    review,
    headAt: receipt?.changes?.headAt,
  });
}
