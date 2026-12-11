import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Github, Globe, Loader2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslation } from "react-i18next";
import { toast } from "@/lib/toast";
import { getVersion } from "@tauri-apps/api/app";
import { settingsApi } from "@/lib/api";
import { ShoalLockup } from "@/shoal/ShoalLockup";
import { openWelcome } from "@/shoal/Welcome";
import {
  SHOAL_RELEASED,
  SHOAL_REPOSITORY,
  SHOAL_WEBSITE,
  UPSTREAM_REPOSITORY,
  releaseUrl,
} from "@/shoal/brand";

// The app's own version (getVersion: local, no network), kept so a remount draws it at once.
let appVersionCache: string | null = null;

/** Settings → About: the lockup and slogan, the version, where the project lives, and the credit. */
export function AboutSection() {
  const { t } = useTranslation();
  const [version, setVersion] = useState<string | null>(() => appVersionCache);
  const [isLoadingVersion, setIsLoadingVersion] = useState(
    () => appVersionCache === null,
  );

  useEffect(() => {
    let active = true;
    const loadAppVersion = async () => {
      try {
        const appVersion = await getVersion();
        appVersionCache = appVersion;
        if (active) {
          setVersion(appVersion);
        }
      } catch (error) {
        console.error("[AboutSection] Failed to load app version", error);
        if (active) {
          setVersion(null);
        }
      } finally {
        if (active) {
          setIsLoadingVersion(false);
        }
      }
    };

    void loadAppVersion();
    return () => {
      active = false;
    };
  }, []);

  const handleOpenReleaseNotes = useCallback(async () => {
    try {
      await settingsApi.openExternal(releaseUrl(version ?? ""));
    } catch (error) {
      console.error("[AboutSection] Failed to open release notes", error);
      toast.error(t("settings.openReleaseNotesFailed"));
    }
  }, [t, version]);

  const handleOpenGithub = useCallback(() => {
    void settingsApi.openExternal(SHOAL_REPOSITORY);
  }, []);

  const displayVersion = version ?? t("common.unknown");

  return (
    <div className="divide-y divide-border border-y border-border">
      <div className="flex flex-wrap items-center gap-4 py-4">
        <div className="min-w-0 flex-1">
          {/* The horizontal lockup; the brand book's slogan appears only here */}
          <ShoalLockup className="h-7 w-auto text-brand-ink" />
          <div className="mt-2 font-display text-[15px] font-light text-fg-2">
            {t("shoal.slogan")}
          </div>
          <div className="mt-3 text-body text-fg-1">{t("shoal.appName")}</div>
          <div className="flex flex-wrap items-center gap-2 text-caption text-fg-2">
            {isLoadingVersion ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <span className="tabular-nums">{`${t("common.version")} v${displayVersion}`}</span>
            )}
          </div>
          {!SHOAL_RELEASED && (
            <p className="mt-1 max-w-[560px] text-caption text-fg-3">
              {t("shoal.about.noRelease")}
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 py-4">
        <Button
          type="button"
          variant="neutral"
          size="compact"
          onClick={handleOpenGithub}
        >
          <Github className="h-3.5 w-3.5" />
          {t("settings.github")}
        </Button>
        <Button
          type="button"
          variant="neutral"
          size="compact"
          onClick={() => settingsApi.openExternal(SHOAL_WEBSITE)}
        >
          <Globe className="h-3.5 w-3.5" />
          {t("settings.officialWebsite")}
        </Button>
        <Button
          type="button"
          variant="neutral"
          size="compact"
          onClick={openWelcome}
        >
          <Sparkles className="h-3.5 w-3.5" />
          {t("shoal.about.welcomeAgain")}
        </Button>
        {SHOAL_RELEASED && (
          <Button
            type="button"
            variant="neutral"
            size="compact"
            onClick={handleOpenReleaseNotes}
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t("settings.releaseNotes")}
          </Button>
        )}
      </div>

      <div className="py-3">
        <button
          type="button"
          className="text-caption text-fg-3 transition-colors hover:text-fg-2"
          onClick={() => settingsApi.openExternal(UPSTREAM_REPOSITORY)}
        >
          {t("shoal.acknowledgement")}
        </button>
      </div>
    </div>
  );
}
