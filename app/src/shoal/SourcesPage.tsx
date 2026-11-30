import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plug, Trash2 } from "lucide-react";
import type { AppId } from "@/lib/api";
import { providersApi } from "@/lib/api";
import type { Provider } from "@/types";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { HoverTip } from "@/components/ui/hover-tip";
import { Input } from "@/components/ui/input";
import { toast } from "@/lib/toast";
import { extractErrorMessage } from "@/utils/errorUtils";
import { KeySource } from "./KeySource";
import { sourceLine } from "./sourceLine";
import { SOURCED_CLIENTS, type Client } from "./start";

/** What a source says under its name: the client's own sign-in, or the model it starts with and where it goes */
export function sourceText(
  app: Client,
  provider: Provider,
  ownSignIn: (app: Client) => string,
  noAddress: string,
): string {
  const line = sourceLine(app, provider.settingsConfig);
  if (provider.kind === "own")
    return [ownSignIn(app), line.model].filter(Boolean).join(" · ");
  return [line.model, line.host].filter(Boolean).join(" · ") || noAddress;
}

/**
 * Model sources: for each client a session can be started in on a source of the workbench's choosing, its sources one
 * row each, with the model and the host or that it is the client's own sign-in. A source is added from a key, renamed
 * or deleted here; which one a session runs on is chosen where the session starts.
 */
export function SourcesPage({
  apps,
  tabs,
}: {
  /** The clients shown in the sidebar */
  apps: AppId[];
  tabs?: ReactNode;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const clients = SOURCED_CLIENTS.filter((client) => apps.includes(client));
  const lists = useQueries({
    queries: clients.map((app) => ({
      queryKey: ["providers", app],
      queryFn: () => providersApi.getAll(app),
    })),
  });
  const [renaming, setRenaming] = useState<{
    app: Client;
    id: string;
    name: string;
  } | null>(null);
  const [deleting, setDeleting] = useState<{
    app: Client;
    provider: Provider;
  } | null>(null);

  // the pages that list a client's sources read them again
  const changed = (app: Client) => {
    for (const queryKey of [
      ["providers", app],
      ["shoal", "session-sources", app],
      ["shoal", "plans", "providers", app],
    ])
      void queryClient.invalidateQueries({ queryKey });
  };

  const rename = async (app: Client, provider: Provider, name: string) => {
    setRenaming(null);
    if (!name || name === provider.name) return;
    try {
      await providersApi.update({ ...provider, name }, app);
      changed(app);
    } catch (e) {
      toast.error(extractErrorMessage(e));
    }
  };

  const remove = async () => {
    if (!deleting) return;
    const { app, provider } = deleting;
    setDeleting(null);
    try {
      await providersApi.delete(provider.id, app);
      changed(app);
    } catch (e) {
      toast.error(extractErrorMessage(e));
    }
  };

  return (
    <>
      <AppPageHeader
        icon={<Plug className="h-5 w-5" strokeWidth={1.5} />}
        title={t("appPage.providers")}
        titleExtra={tabs && <span className="ms-2 flex shrink-0">{tabs}</span>}
      />
      <div
        id="main-content"
        className="min-h-0 flex-1 overflow-y-auto scroll-stable"
      >
        <div className="max-w-3xl space-y-10 px-6 pb-10 pt-4">
          {clients.map((app, i) => {
            const sources = Object.values(lists[i].data ?? {}).sort(
              (a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0),
            );
            return (
              <section
                key={app}
                className="space-y-2"
                data-testid={`sources-${app}`}
              >
                <h2 className="flex items-center gap-2 font-mono text-badge text-fg-3">
                  <AppGlyph app={app} size={14} />
                  {APP_DISPLAY_NAME[app]}
                </h2>
                {sources.length === 0 ? (
                  <p className="text-body text-fg-2">
                    {lists[i].isPending ? "…" : t("shoal.harness.noSource")}
                  </p>
                ) : (
                  <ul className="divide-y divide-border border-y border-border">
                    {sources.map((provider) => {
                      const own = provider.kind === "own";
                      const editing =
                        renaming?.app === app && renaming.id === provider.id;
                      return (
                        <li
                          key={provider.id}
                          className="flex min-h-11 items-center gap-2 py-2"
                        >
                          <div className="min-w-0 flex-1">
                            {editing ? (
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void rename(
                                    app,
                                    provider,
                                    renaming.name.trim(),
                                  );
                                }}
                              >
                                <Input
                                  autoFocus
                                  value={renaming.name}
                                  aria-label={t("shoal.sources.rename", {
                                    name: provider.name,
                                  })}
                                  onChange={(e) =>
                                    setRenaming({
                                      ...renaming,
                                      name: e.target.value,
                                    })
                                  }
                                  onBlur={() => setRenaming(null)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Escape") {
                                      e.stopPropagation();
                                      setRenaming(null);
                                    }
                                  }}
                                  autoComplete="off"
                                />
                              </form>
                            ) : (
                              <div className="truncate text-body font-medium text-fg-1">
                                {provider.name}
                              </div>
                            )}
                            <div className="truncate text-caption text-fg-3">
                              {sourceText(
                                app,
                                provider,
                                (client) =>
                                  t("shoal.sources.ownSignIn", {
                                    app: APP_DISPLAY_NAME[client],
                                  }),
                                t("shoal.sources.noAddress"),
                              )}
                            </div>
                            {/* never offered where a session starts */}
                            {provider.kind === "unavailable" && (
                              <div className="text-caption text-warning-text">
                                {t("shoal.sources.unavailable")}
                              </div>
                            )}
                          </div>
                          <HoverTip
                            content={t("shoal.sources.rename", {
                              name: provider.name,
                            })}
                          >
                            <Button
                              variant="quiet"
                              size="icon-compact"
                              className="h-8 w-8"
                              aria-label={t("shoal.sources.rename", {
                                name: provider.name,
                              })}
                              onClick={() =>
                                setRenaming({
                                  app,
                                  id: provider.id,
                                  name: provider.name,
                                })
                              }
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                          </HoverTip>
                          {/* the client's own sign-in is not a source the workbench added: it stays */}
                          {!own && (
                            <HoverTip
                              content={t("shoal.sources.delete", {
                                name: provider.name,
                              })}
                            >
                              <Button
                                variant="quiet"
                                size="icon-compact"
                                className="h-8 w-8"
                                aria-label={t("shoal.sources.delete", {
                                  name: provider.name,
                                })}
                                onClick={() => setDeleting({ app, provider })}
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </HoverTip>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })}
          {clients.length > 0 && (
            <KeySource
              app={clients[0]}
              clients={clients}
              onAdded={(_id, client) => changed(client)}
            />
          )}
        </div>
      </div>

      <ConfirmDialog
        isOpen={deleting !== null}
        title={t("shoal.sources.deleteTitle")}
        message={t("shoal.sources.deleteMessage", {
          name: deleting?.provider.name ?? "",
        })}
        confirmText={t("common.delete")}
        variant="destructive"
        onConfirm={() => void remove()}
        onCancel={() => setDeleting(null)}
      />
    </>
  );
}
