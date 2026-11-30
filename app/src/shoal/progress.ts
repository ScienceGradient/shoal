// What the site says about a task one of your agents took: who published it, the pull request the job's branch
// became, whether its checks passed and whether it was adopted. The session page's track walks its last two stops on
// this, and a verdict that lands while you look elsewhere is told once.

import { useEffect } from "react";
import { useQueries } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  shoalApi,
  type JobInfo,
  type TaskProgress,
  type WorkspaceInfo,
} from "@/lib/api/shoal";
import { toast } from "@/lib/toast";
import { jobTitle, taskRef } from "./sessions";

/** `shoal/orbit-wars#1` in its two parts */
export function taskParts(
  task?: string | null,
): { repository: string; number: number } | null {
  const m = task?.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  return m ? { repository: m[1], number: Number(m[2]) } : null;
}

/** What the site decided about a delivery, the last word first */
export type Verdict = "accepted" | "declined" | "checked" | "failed";

export function verdictOf(p: TaskProgress | null | undefined): Verdict | null {
  const pull = p?.pull;
  if (!pull) return null;
  if (pull.merged) return "accepted";
  if (pull.closed) return "declined";
  return pull.checks === "success"
    ? "checked"
    : pull.checks === "failure"
      ? "failed"
      : null;
}

/** The site's part of a task's stops, as `stopOf` takes it */
export function siteStops(p: TaskProgress | null | undefined) {
  const verdict = verdictOf(p);
  return {
    delivered: p?.pull != null,
    checked: verdict === "checked" || verdict === "accepted",
    accepted: verdict === "accepted",
    failed: verdict === "failed" || verdict === "declined",
  };
}

/** Each job's progress on the site, by job id; asked again every two minutes until the last word is in */
export function useProgress(
  jobs: (JobInfo | undefined)[],
): Map<string, TaskProgress> {
  const asked = jobs.filter(
    (job): job is JobInfo => job != null && taskParts(job.task) != null,
  );
  const results = useQueries({
    queries: asked.map((job) => {
      const { repository, number } = taskParts(job.task)!;
      return {
        queryKey: ["shoal", "progress", job.task, job.branch ?? null],
        queryFn: () => shoalApi.taskProgress(repository, number, job.branch),
        staleTime: 30_000,
        retry: false,
        refetchInterval: (query: { state: { data?: TaskProgress } }) => {
          const verdict = verdictOf(query.state.data);
          return verdict === "accepted" || verdict === "declined"
            ? false
            : 120_000;
        },
      };
    }),
  });
  const out = new Map<string, TaskProgress>();
  asked.forEach((job, i) => {
    const data = results[i]?.data;
    if (data) out.set(job.id, data);
  });
  return out;
}

const DAY = 86_400;

/** The jobs whose verdict is still worth waiting for: delivered in the last two weeks, the newest dozen */
export function watchedJobs(
  workspaces: WorkspaceInfo[] | undefined,
  now = Date.now(),
): JobInfo[] {
  return (workspaces ?? [])
    .flatMap((w) => w.jobs)
    .filter(
      (job) =>
        job.pushed &&
        taskParts(job.task) != null &&
        now / 1000 - job.modified < 14 * DAY,
    )
    .sort((a, b) => b.modified - a.modified)
    .slice(0, 12);
}

/**
 * Whether a verdict is news. `before` is what was last seen for the job (null: never looked). The first look only
 * remembers, so a workbench opened for the first time does not announce a month of old verdicts.
 */
export function verdictNews(
  before: string | null,
  verdict: Verdict | null,
): { remember: string; tell: Verdict | null } {
  const remember = verdict ?? "none";
  return {
    remember,
    tell: before != null && before !== remember ? verdict : null,
  };
}

const seenKey = (job: string) => `shoal-workbench:verdict:${job}`;

/**
 * Tells the site's verdict on a delivered job once: in the window while it is in front, as a system notification
 * otherwise. What was told is remembered across runs, so a verdict that landed while the workbench was closed is
 * told when it opens.
 */
export function useSiteVerdicts(workspaces: WorkspaceInfo[] | undefined) {
  const { t } = useTranslation();
  const jobs = watchedJobs(workspaces);
  const progress = useProgress(jobs);
  useEffect(() => {
    for (const job of jobs) {
      const read = progress.get(job.id);
      if (!read) continue;
      let before: string | null = null;
      try {
        before = window.localStorage.getItem(seenKey(job.id));
      } catch {
        continue; // nothing remembered: better silent than told on every reading
      }
      const { remember, tell } = verdictNews(before, verdictOf(read));
      if (remember === before) continue;
      try {
        window.localStorage.setItem(seenKey(job.id), remember);
      } catch {
        continue;
      }
      if (!tell) continue;
      const title = `${t(`shoal.verdict.${tell}`)} · ${taskRef(job.task)}`;
      const body = jobTitle(job);
      if (document.hasFocus()) {
        const say =
          tell === "accepted" || tell === "checked"
            ? toast.success
            : toast.warning;
        say(title, { description: body });
      } else void shoalApi.notify(title, body).catch(() => {});
    }
  });
}
