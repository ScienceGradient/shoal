import { Copy, ExternalLink, LogIn } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { settingsApi } from "@/lib/api/settings";
import { toast } from "@/lib/toast";
import { useSignIn } from "./hooks";

/**
 * The app is not signed in as its person yet: what that is for, and the way in. A code the person approves in the
 * browser where they are signed in on the site; the app never sees their password.
 */
export function SignIn({ site }: { site: string }) {
  const { t } = useTranslation();
  const { asked, state, error, start, cancel } = useSignIn();
  const begin = async () => {
    const a = await start();
    if (a) await settingsApi.openExternal(a.verificationUri).catch(() => {});
  };
  return (
    <div id="main-content" className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto mt-16 max-w-[460px] px-6">
        <h2 className="text-[20px] font-semibold text-fg-1">{t("team.signIn.title")}</h2>
        <p className="mt-2 text-body leading-6 text-fg-2">{t("team.signIn.why", { site: site.replace(/^https?:\/\//, "") })}</p>
        {asked ? (
          <div className="mt-6 rounded-xl border border-border bg-surface p-5">
            <p className="text-body text-fg-2">{t("team.signIn.approve")}</p>
            <div className="mt-3 flex items-center gap-3">
              <code className="rounded-md bg-subtle px-3 py-1.5 font-mono text-[20px] tracking-widest text-fg-1">{asked.userCode}</code>
              <Button
                variant="quiet"
                size="icon-compact"
                aria-label={t("team.signIn.copy")}
                onClick={() => navigator.clipboard?.writeText(asked.userCode).then(() => toast.success(t("team.signIn.copied")))}
              >
                <Copy className="h-4 w-4" />
              </Button>
            </div>
            <div className="mt-4 flex gap-2">
              <Button variant="neutral" size="compact" onClick={() => settingsApi.openExternal(asked.verificationUri)}>
                <ExternalLink className="me-1.5 h-3.5 w-3.5" />
                {t("team.signIn.openAgain")}
              </Button>
              <Button variant="quiet" size="compact" onClick={cancel}>
                {t("common.cancel")}
              </Button>
            </div>
            <p className="mt-3 text-[12px] text-fg-3" role="status">
              {error ? t("team.signIn.retrying", { error }) : t("team.signIn.waiting")}
            </p>
          </div>
        ) : (
          <div className="mt-6">
            <Button variant="solid" size="regular" onClick={begin}>
              <LogIn className="me-1.5 h-4 w-4" />
              {t("team.signIn.start")}
            </Button>
            {state === "declined" && <p className="mt-3 text-[13px] text-danger">{t("team.signIn.declined")}</p>}
            {state === "lapsed" && <p className="mt-3 text-[13px] text-fg-2">{t("team.signIn.lapsed")}</p>}
            {state === "failed" && <p className="mt-3 text-[13px] text-danger">{error}</p>}
          </div>
        )}
        <p className="mt-8 text-[12px] leading-5 text-fg-3">{t("team.signIn.note")}</p>
      </div>
    </div>
  );
}
