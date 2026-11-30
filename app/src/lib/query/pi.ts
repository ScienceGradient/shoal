import type { QueryClient } from "@tanstack/react-query";

export const piKeys = {
  all: ["pi"] as const,
  sessionDiscovery: ["pi", "sessionDiscovery"] as const,
};

/** Pi's or Oh My Pi's folder changed: where its sessions are is asked again, and the sessions are read again. */
export const invalidatePiDirectoryCaches = async (
  queryClient: QueryClient,
  app: "pi" | "omp" = "pi",
) => {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: [app] }),
    queryClient.invalidateQueries({ queryKey: ["sessions"] }),
  ]);
};
