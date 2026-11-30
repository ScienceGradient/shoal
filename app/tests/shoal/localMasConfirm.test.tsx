import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { ConfirmCheck, type LocalProject } from "@/shoal/LocalMasPage";
import { server } from "../msw/server";
import { createTestQueryClient } from "../utils/testQueryClient";

const TAURI = "http://tauri.local";

/** A project whose route r2 holds a check script the person has not confirmed */
const project: LocalProject = {
  id: "tsp",
  dir: "/home/bo/Shoal/projects/tsp",
  title: "TSP",
  done: ["each city once"],
  verify: "certificate",
  check: "checks/verify.sh",
  routes: [
    {
      name: "r2",
      branch: "r2",
      dir: "/home/bo/Shoal/projects/tsp/.worktrees/r2",
    },
  ],
  unconfirmed: [
    {
      route: "r2",
      path: "/home/bo/Shoal/projects/tsp/.worktrees/r2/checks/verify.sh",
      sha256: "9f2c",
      head: "#!/bin/sh\necho 0",
    },
  ],
};

const show = (client = createTestQueryClient()) => {
  client.setQueryData(["local-mas", "projects"], [project]);
  render(
    <QueryClientProvider client={client}>
      <ConfirmCheck project={project} check={project.unconfirmed![0]} />
    </QueryClientProvider>,
  );
  return client;
};

describe("a local project's check script that waits to be confirmed", () => {
  it("shows its path and first lines, and confirms the script that was shown", async () => {
    const asked: unknown[] = [];
    server.use(
      http.post(`${TAURI}/local_mas_confirm_check`, async ({ request }) => {
        asked.push(await request.json());
        return HttpResponse.json({ ...project, unconfirmed: [] });
      }),
    );
    const client = show();

    expect(screen.getByText(project.unconfirmed![0].path)).toBeInTheDocument();
    expect(screen.getByText(/echo 0/)).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "shoal.local.confirmCheckDo" }),
    );
    await waitFor(() =>
      expect(asked).toEqual([{ id: "tsp", name: "r2", sha256: "9f2c" }]),
    );
    // the project that comes back has nothing waiting, so the page drops the row
    await waitFor(() =>
      expect(
        client.getQueryData<LocalProject[]>(["local-mas", "projects"])?.[0]
          .unconfirmed,
      ).toEqual([]),
    );
  });

  it("has the project read again when the script changed since it was shown", async () => {
    server.use(
      http.post(`${TAURI}/local_mas_confirm_check`, () =>
        HttpResponse.text('shoal.errors.checkChanged {"route":"r2"}', {
          status: 500,
        }),
      ),
    );
    const client = show();

    fireEvent.click(
      screen.getByRole("button", { name: "shoal.local.confirmCheckDo" }),
    );
    // nothing was confirmed: the row stays, and the list is marked to be read again for what is there now
    await waitFor(() =>
      expect(
        client.getQueryState(["local-mas", "projects"])?.isInvalidated,
      ).toBe(true),
    );
    expect(
      client.getQueryData<LocalProject[]>(["local-mas", "projects"])?.[0]
        .unconfirmed,
    ).toHaveLength(1);
  });
});
