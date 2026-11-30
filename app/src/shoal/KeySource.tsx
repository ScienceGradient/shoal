import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound, Loader2, X } from "lucide-react";
import { providersApi } from "@/lib/api";
import { deeplinkApi } from "@/lib/api/deeplink";
import { fetchModelsForConfig, type FetchedModel } from "@/lib/api/model-fetch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { extractErrorMessage } from "@/utils/errorUtils";
import { cardSource, sameSource } from "./cardSource";
import {
  cleanEndpoint,
  endpointExample,
  endpointFor,
  hostOf,
  isEndpoint,
  maskKey,
} from "./endpoint";
import { claudeTiers, planModels, type ClaudePick } from "./models";
import { CLIENT_NAMES, type Client } from "./start";

/** A key shorter than this is a typo, not a key */
const MIN_KEY = 8;

type Step =
  | { kind: "closed" }
  | { kind: "form"; error?: string }
  | { kind: "checking" }
  /** The models the source lists, narrowed to what the client can run */
  | { kind: "choose"; models: FetchedModel[]; options: string[] }
  /** No list to choose from (it could not be read, or names nothing the client can run) */
  | { kind: "noList"; reason: string; failed: boolean }
  | { kind: "saving"; back: Step };

/** The models a source is saved with, as the import takes them */
type ModelFields = {
  model?: string;
  opusModel?: string;
  sonnetModel?: string;
  haikuModel?: string;
};

/**
 * The models a source lists. For Gemini CLI, Google's own way is asked first (its key in `x-goog-api-key`,
 * `/v1beta/models`: Google refuses a key sent as a bearer token), then the OpenAI way a relay may answer instead.
 */
async function readModels(
  client: Client,
  address: string,
  key: string,
): Promise<FetchedModel[]> {
  if (client === "gemini") {
    try {
      const models = await fetchModelsForConfig(
        address,
        key,
        undefined,
        undefined,
        undefined,
        { apiFormat: "google-generative-ai" },
      );
      if (models.length) return models;
    } catch {
      // not Google's way: the OpenAI way below
    }
  }
  return fetchModelsForConfig(address, key);
}

/**
 * Adds a model source from a key: the client it is for, its address and its key, each in a field of its own (nothing
 * is read out of pasted text), and a name to tell it from the client's other sources. The source is then asked for
 * its models, and the client's are chosen among those it can run, the best already picked (`models.ts`): Claude Code
 * a main and a fast one that its Opus, Sonnet and Haiku follow, the others one model. When no list can be read,
 * Claude Code and Gemini CLI keep their own defaults (Gemini CLI's model may be named), and Codex and OpenCode are
 * told a model by name. Nothing of the client's own configuration changes.
 */
export function KeySource({
  app,
  clients,
  onAdded,
}: {
  /** The client chosen at first: the one on the page's band */
  app: Client;
  /** The clients a key can be added for: those on this computer */
  clients: Client[];
  onAdded: (id: string, client: Client) => void;
}) {
  const { t } = useTranslation();
  const [step, setStep] = useState<Step>({ kind: "closed" });
  const [client, setClient] = useState<Client>(app);
  const [endpoint, setEndpoint] = useState("");
  const [apiKey, setApiKey] = useState("");
  /** How the source is listed ("Claude API"); its host when left empty */
  const [name, setName] = useState("");
  const [claude, setClaude] = useState<ClaudePick>({ main: "", fast: "" });
  /** The one model of a client that takes one (all but Claude Code) */
  const [single, setSingle] = useState("");
  /** Which reading of the models is the latest: one still under way when the form is closed or sent again is dropped */
  const run = useRef(0);

  const close = () => {
    run.current += 1;
    setStep({ kind: "closed" });
    setEndpoint("");
    setApiKey("");
    setName("");
    setSingle("");
  };

  /** Saves the source, or finds it there already (the same address and key added before) */
  const save = async (fields: ModelFields) => {
    const address = endpointFor(client, endpoint);
    const key = apiKey.trim();
    if (!isEndpoint(address) || !key) return;
    const back = step;
    setStep({ kind: "saving", back });
    try {
      // A card there already only when it is the same source, model and all, and one a session can start with;
      // the same key with another model is a source of its own
      const wanted = { address, key, model: fields.model };
      const same = Object.values(await providersApi.getAll(client)).find(
        (p) =>
          p.kind !== "unavailable" && sameSource(cardSource(p, client), wanted),
      );
      const id =
        same?.id ??
        (
          (await deeplinkApi.importFromDeeplink({
            version: "v1",
            resource: "provider",
            app: client,
            name: name.trim() || hostOf(address),
            endpoint: address,
            apiKey: key,
            // kept out of the client's own configuration (OpenCode's would otherwise take the card, key and all)
            enabled: false,
            ...fields,
          })) as { id: string }
        ).id;
      close();
      onAdded(id, client);
    } catch (e) {
      // back to the fields, the address and key kept, with why it was not saved
      setStep({ kind: "form", error: extractErrorMessage(e) });
    }
  };

  /** The address and key checked, then the source asked for its models */
  const next = async () => {
    if (!isEndpoint(endpoint)) {
      setStep({ kind: "form", error: t("shoal.addKey.badEndpoint") });
      return;
    }
    if (apiKey.trim().length < MIN_KEY) {
      setStep({ kind: "form", error: t("shoal.addKey.shortKey") });
      return;
    }
    const mine = ++run.current;
    setStep({ kind: "checking" });
    // a model typed for another client, or before, is not this one's
    setSingle("");
    let models: FetchedModel[];
    try {
      models = await readModels(client, cleanEndpoint(endpoint), apiKey.trim());
    } catch (e) {
      if (run.current !== mine) return;
      setStep({ kind: "noList", reason: extractErrorMessage(e), failed: true });
      return;
    }
    // closed, or sent again, while the list was read
    if (run.current !== mine) return;
    const plan = planModels(models);
    const options = plan.options[client];
    if (!options.length) {
      setStep({
        kind: "noList",
        reason: models.length
          ? t("shoal.addKey.noneFor", {
              count: models.length,
              client: CLIENT_NAMES[client],
            })
          : t("shoal.addKey.noList"),
        failed: false,
      });
      return;
    }
    setClaude(plan.claude);
    setSingle(client === "claude" ? "" : plan.single[client]);
    setStep({ kind: "choose", models, options });
  };

  const add = () => {
    if (step.kind === "choose" && client === "claude") {
      const tiers = claudeTiers(step.models, claude);
      void save({
        model: tiers.main,
        opusModel: tiers.opus,
        sonnetModel: tiers.sonnet,
        haikuModel: tiers.haiku,
      });
    } else if (client === "claude") {
      // Claude Code without a list: its own default models
      void save({});
    } else {
      const model = single.trim();
      void save(model ? { model } : {});
    }
  };

  /** Without a list, Codex and OpenCode need a model by name; Gemini CLI may be given one */
  const needsModel = client === "codex" || client === "opencode";

  if (step.kind === "closed")
    return (
      <button
        type="button"
        onClick={() => {
          setClient(clients.includes(app) ? app : (clients[0] ?? app));
          setStep({ kind: "form" });
        }}
        className="flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-body text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
      >
        <KeyRound className="h-3.5 w-3.5" strokeWidth={1.5} />
        {t("shoal.addKey.row")}
      </button>
    );

  const cancel = (
    <button
      type="button"
      aria-label={t("common.cancel")}
      onClick={close}
      className="grid h-6 w-6 shrink-0 place-items-center rounded-control text-fg-3 hover:bg-subtle hover:text-fg-1"
    >
      <X className="h-3.5 w-3.5" />
    </button>
  );
  const frame =
    "space-y-2.5 rounded-control px-2.5 py-2 text-body shadow-[inset_0_0_0_1px_var(--border-strong)]";

  if (step.kind === "form" || step.kind === "checking") {
    const checking = step.kind === "checking";
    return (
      <form
        className={frame}
        onSubmit={(e) => {
          e.preventDefault();
          void next();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") close();
        }}
      >
        <div className="flex items-center gap-1.5">
          <span id="add-key-for" className="me-1 text-caption text-fg-3">
            {t("shoal.addKey.for")}
          </span>
          <div
            role="radiogroup"
            aria-labelledby="add-key-for"
            className="flex items-center gap-1"
          >
            {clients.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={client === c}
                disabled={checking}
                onClick={() => setClient(c)}
                className={cn(
                  "rounded-control px-2 py-0.5 text-caption transition-colors",
                  client === c
                    ? "bg-selected text-fg-1"
                    : "text-fg-3 hover:bg-subtle hover:text-fg-1",
                )}
              >
                {CLIENT_NAMES[c]}
              </button>
            ))}
          </div>
          <span className="ms-auto">{cancel}</span>
        </div>
        <label className="flex flex-col gap-0.5">
          <span className="text-caption text-fg-3">
            {t("shoal.addKey.endpoint")}
          </span>
          <Input
            autoFocus
            required
            value={endpoint}
            disabled={checking}
            onChange={(e) => setEndpoint(e.target.value)}
            placeholder={endpointExample(client)}
            className="font-mono"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        {isEndpoint(endpoint) &&
          endpointFor(client, endpoint) !== cleanEndpoint(endpoint) && (
            <p className="m-0 text-caption text-fg-3">
              {t("shoal.addKey.usedAs", {
                client: CLIENT_NAMES[client],
                address: endpointFor(client, endpoint),
              })}
            </p>
          )}
        <label className="flex flex-col gap-0.5">
          <span className="text-caption text-fg-3">
            {t("shoal.addKey.key")}
          </span>
          <Input
            required
            type="password"
            value={apiKey}
            disabled={checking}
            onChange={(e) => setApiKey(e.target.value)}
            className="font-mono"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-caption text-fg-3">
            {t("shoal.addKey.name")}
          </span>
          <Input
            value={name}
            disabled={checking}
            onChange={(e) => setName(e.target.value)}
            placeholder={
              isEndpoint(endpoint)
                ? hostOf(cleanEndpoint(endpoint))
                : t("shoal.addKey.namePlaceholder")
            }
            autoComplete="off"
          />
        </label>
        {step.kind === "form" && step.error && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            {step.error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          {checking && (
            <span className="flex items-center gap-1.5 text-caption text-fg-3">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("shoal.addKey.checking")}
            </span>
          )}
          <Button
            type="submit"
            variant="neutral"
            size="compact"
            disabled={checking || !endpoint.trim() || !apiKey.trim()}
          >
            {t("shoal.addKey.next")}
          </Button>
        </div>
      </form>
    );
  }

  const saving = step.kind === "saving";
  const shown = saving ? step.back : step;
  const head = (
    <div className="flex items-center gap-2">
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="truncate">
          {name.trim() || hostOf(cleanEndpoint(endpoint))}
        </span>
        <span className="shrink-0 font-mono text-caption text-fg-3">
          {maskKey(apiKey.trim())}
        </span>
        <span className="shrink-0 text-caption text-fg-3">
          {CLIENT_NAMES[client]}
          {shown.kind === "choose" &&
            ` · ${t("shoal.addKey.models", { count: shown.models.length })}`}
        </span>
      </span>
      <span className="ms-auto">{cancel}</span>
    </div>
  );
  const footer = (ready: boolean) => (
    <div className="flex items-center justify-end gap-2">
      <Button
        type="button"
        variant="quiet"
        size="compact"
        disabled={saving}
        onClick={() => setStep({ kind: "form" })}
      >
        {t("shoal.addKey.back")}
      </Button>
      <Button
        type="button"
        variant="neutral"
        size="compact"
        disabled={saving || !ready}
        onClick={add}
      >
        {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {t("shoal.addKey.add")}
      </Button>
    </div>
  );

  if (shown.kind === "choose") {
    const tiers = claudeTiers(shown.models, claude);
    return (
      <div className={frame}>
        {head}
        {client === "claude" ? (
          <div className="space-y-1">
            <div className="grid grid-cols-2 gap-2">
              <ModelSelect
                label={t("shoal.addKey.main")}
                value={claude.main}
                options={shown.options}
                onChange={(main) => setClaude({ ...claude, main })}
              />
              <ModelSelect
                label={t("shoal.addKey.fast")}
                value={claude.fast}
                options={shown.options}
                onChange={(fast) => setClaude({ ...claude, fast })}
              />
            </div>
            <p
              className="m-0 truncate text-caption text-fg-3"
              title={t("shoal.addKey.tiers", tiers)}
            >
              {t("shoal.addKey.tiers", tiers)}
            </p>
          </div>
        ) : (
          <ModelSelect
            label={t("shoal.addKey.model")}
            value={single}
            options={shown.options}
            onChange={setSingle}
          />
        )}
        {footer(client === "claude" ? !!claude.main : !!single)}
      </div>
    );
  }

  if (shown.kind === "noList")
    return (
      <div className={frame}>
        {head}
        <p
          role={shown.failed ? "alert" : undefined}
          title={shown.reason}
          className={cn(
            "m-0 truncate text-caption",
            shown.failed ? "text-danger-text" : "text-fg-3",
          )}
        >
          {shown.reason}
        </p>
        {client === "claude" ? (
          <p className="m-0 text-caption text-fg-3">
            {t("shoal.addKey.claudeDefault")}
          </p>
        ) : (
          <label className="flex flex-col gap-0.5">
            <span className="text-caption text-fg-3">
              {needsModel
                ? t("shoal.addKey.needsModel", { client: CLIENT_NAMES[client] })
                : t("shoal.addKey.optionalModel", {
                    client: CLIENT_NAMES[client],
                  })}
            </span>
            <Input
              required={needsModel}
              value={single}
              disabled={saving}
              onChange={(e) => setSingle(e.target.value)}
              aria-label={t("shoal.addKey.model")}
              className="font-mono"
              spellCheck={false}
            />
          </label>
        )}
        {footer(!needsModel || !!single.trim())}
      </div>
    );

  return null;
}

/** One of a client's models, chosen among those it can run, with its label above */
function ModelSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-0.5">
      <span className="text-caption text-fg-3">{label}</span>
      <select
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 w-full min-w-0 truncate rounded-control border border-border bg-transparent px-2 font-mono text-caption text-fg-1"
      >
        {options.map((id) => (
          <option key={id} value={id}>
            {id}
          </option>
        ))}
      </select>
    </label>
  );
}
