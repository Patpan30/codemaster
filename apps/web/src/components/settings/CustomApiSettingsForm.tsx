import {
  AuthProvidersManageScope,
  normalizeCustomApiBaseUrl,
  type EnvironmentId,
  type ProviderCustomApiDriver,
  type ProviderCustomApiModel,
  type ProviderCustomApiTestConnectionResult,
  type ProviderInstanceId,
  type SecretReference,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { AlertTriangleIcon, CheckCircle2Icon, DownloadIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { observeResize } from "../../lib/observeResize";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import {
  apiKeyForCustomApiRpc,
  customApiConnectionSignature,
  normalizeCustomApiModels,
  resolveCustomApiDefaultModel,
  validateCustomApiDraft,
  type CustomApiDraftValidationError,
  type CustomApiFormDraft,
} from "./CustomApiSettingsForm.logic";
import { SecretSourceInput, type SecretSource } from "./SecretSourceInput";
import { SettingsRow } from "./settingsLayout";

const SAME_AS_DEFAULT_MODEL = "__same_as_default__";
/** Longer than the wizard takes to grow around a new result. */
const WIZARD_GROWTH_MS = 300;

/**
 * Scrolls a new test result into view. The wizard clips whatever it has not grown to fit yet, so
 * this follows that growth, then stops: later growth comes from the user editing fields above.
 */
function revealTestResult(result: HTMLElement | null) {
  if (result === null) return;
  const reveal = () => result.scrollIntoView({ block: "nearest" });
  reveal();
  const wizard = result.closest('[data-slot="animated-height"]');
  if (wizard === null) return;
  const stopFollowing = observeResize(wizard, reveal);
  const timer = window.setTimeout(stopFollowing, WIZARD_GROWTH_MS);
  return () => {
    window.clearTimeout(timer);
    stopFollowing();
  };
}

export interface CustomApiConnectionTestState {
  readonly status: "idle" | "testing" | "passed" | "failed";
  readonly message: string | null;
  readonly passedSignature: string | null;
}

export const INITIAL_CUSTOM_API_TEST_STATE: CustomApiConnectionTestState = {
  status: "idle",
  message: null,
  passedSignature: null,
};

export function useCustomApiConnectionActions(input: {
  readonly environmentId: EnvironmentId;
  readonly driver: ProviderCustomApiDriver;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly savedDraft?: CustomApiFormDraft | null | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const listModelsCommand = useAtomCommand(serverEnvironment.listCustomApiModels, {
    reportFailure: false,
  });
  const testConnectionCommand = useAtomCommand(serverEnvironment.testCustomApiConnection, {
    reportFailure: false,
  });

  const validationMessage = (error: CustomApiDraftValidationError): string => {
    switch (error) {
      case "missing_base_url":
        return gt`Base URL is required.`;
      case "invalid_base_url":
        return gt`Enter a valid http:// or https:// Base URL without query parameters.`;
      case "base_url_changed":
        return gt`The Base URL changed. Enter the API key again.`;
      case "missing_key":
        return gt`Enter an API key. If your endpoint doesn't check keys, enter any value.`;
      case "missing_models":
        return gt`Add at least one model ID.`;
    }
  };

  const fetchModels = async (
    draft: CustomApiFormDraft,
  ): Promise<
    | { readonly ok: true; readonly models: ReadonlyArray<ProviderCustomApiModel> }
    | { readonly ok: false; readonly message: string }
  > => {
    if (draft.baseUrl.trim().length === 0) {
      return { ok: false, message: gt`Enter a Base URL first.` };
    }
    const normalized = normalizeCustomApiBaseUrl(draft.baseUrl);
    if (normalized === null) {
      return {
        ok: false,
        message: gt`Enter a valid http:// or https:// Base URL without query parameters.`,
      };
    }
    const keyValidation = validateCustomApiDraft(
      { ...draft, models: draft.models.length > 0 ? draft.models : ["_"] },
      input.savedDraft,
    );
    if (keyValidation === "base_url_changed" || keyValidation === "missing_key") {
      return { ok: false, message: validationMessage(keyValidation) };
    }
    const apiKey = apiKeyForCustomApiRpc(draft);
    const result = await listModelsCommand({
      environmentId: input.environmentId,
      input: {
        driver: input.driver,
        baseUrl: normalized,
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      return {
        ok: false,
        message:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Could not fetch models from this endpoint.`,
      };
    }
    if (!result.value.ok) {
      return {
        ok: false,
        message: result.value.message ?? gt`This endpoint did not return a model list.`,
      };
    }
    return { ok: true, models: result.value.models };
  };

  const testConnection = async (
    draft: CustomApiFormDraft,
  ): Promise<{
    readonly ok: boolean;
    readonly result?: ProviderCustomApiTestConnectionResult;
    readonly message: string;
    readonly signature: string;
  }> => {
    const signature = customApiConnectionSignature(draft);
    const validation = validateCustomApiDraft(draft, input.savedDraft);
    if (validation !== null) {
      return { ok: false, message: validationMessage(validation), signature };
    }
    const normalized = normalizeCustomApiBaseUrl(draft.baseUrl)!;
    const defaultModel = resolveCustomApiDefaultModel(draft.models, draft.defaultModel);
    const apiKey = apiKeyForCustomApiRpc(draft);
    const result = await testConnectionCommand({
      environmentId: input.environmentId,
      input: {
        driver: input.driver,
        baseUrl: normalized,
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
        model: defaultModel,
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      return {
        ok: false,
        message:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Connection test failed.`,
        signature,
      };
    }
    return {
      ok: result.value.ok,
      result: result.value,
      message: result.value.message,
      signature,
    };
  };

  return { fetchModels, testConnection, validationMessage };
}

export function CustomApiSettingsForm(props: {
  readonly idPrefix: string;
  readonly environmentId: EnvironmentId;
  readonly driver: ProviderCustomApiDriver;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly savedDraft?: CustomApiFormDraft | null | undefined;
  readonly draft: CustomApiFormDraft;
  readonly onChange: (next: CustomApiFormDraft) => void;
  readonly testState: CustomApiConnectionTestState;
  readonly onTestStateChange: (next: CustomApiConnectionTestState) => void;
  readonly secretSources: ReadonlyArray<SecretSource>;
  readonly readOnly?: boolean | undefined;
  readonly showSaveAction?: boolean | undefined;
  readonly isDirty?: boolean | undefined;
  readonly isSaving?: boolean | undefined;
  readonly onSave?: (() => void) | undefined;
}) {
  const gt = useGT();
  const canManageProviders = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const disabled = props.readOnly === true || !canManageProviders || props.isSaving === true;
  const { fetchModels, testConnection } = useCustomApiConnectionActions({
    environmentId: props.environmentId,
    driver: props.driver,
    instanceId: props.instanceId,
    savedDraft: props.savedDraft,
  });

  const [manualModelInput, setManualModelInput] = useState("");
  const [fetchedModels, setFetchedModels] = useState<ReadonlyArray<ProviderCustomApiModel>>([]);
  const [isFetchingModels, setIsFetchingModels] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const normalizedBaseUrl = normalizeCustomApiBaseUrl(props.draft.baseUrl);
  const models = normalizeCustomApiModels(props.draft.models);
  const defaultModel = resolveCustomApiDefaultModel(models, props.draft.defaultModel);
  const backgroundModel =
    props.draft.backgroundModel.trim().length > 0 &&
    models.includes(props.draft.backgroundModel.trim())
      ? props.draft.backgroundModel.trim()
      : "";
  const isTesting = props.testState.status === "testing";
  const currentSignature = customApiConnectionSignature(props.draft);
  const passedCurrent =
    props.testState.status === "passed" && props.testState.passedSignature === currentSignature;

  const updateDraft = (patch: Partial<CustomApiFormDraft>) => {
    const nextModels = normalizeCustomApiModels(patch.models ?? props.draft.models);
    const nextDefault = resolveCustomApiDefaultModel(
      nextModels,
      patch.defaultModel ?? props.draft.defaultModel,
    );
    const rawBg = (patch.backgroundModel ?? props.draft.backgroundModel).trim();
    const nextBackground = rawBg.length > 0 && nextModels.includes(rawBg) ? rawBg : "";
    props.onChange({
      ...props.draft,
      ...patch,
      models: nextModels,
      defaultModel: nextDefault,
      backgroundModel: nextBackground,
    });
  };

  const addModelId = (rawId: string) => {
    const trimmed = rawId.trim();
    if (trimmed.length === 0) return;
    if (models.includes(trimmed)) {
      setManualModelInput("");
      return;
    }
    updateDraft({ models: [...models, trimmed] });
    setManualModelInput("");
  };

  const toggleModelId = (id: string) => {
    if (models.includes(id)) {
      updateDraft({ models: models.filter((existing) => existing !== id) });
    } else {
      updateDraft({ models: [...models, id] });
    }
  };

  const handleFetchModels = () => {
    if (disabled || isFetchingModels) return;
    setIsFetchingModels(true);
    setFetchError(null);
    void fetchModels(props.draft)
      .then((res) => {
        if (!res.ok) {
          setFetchError(res.message);
          return;
        }
        setFetchedModels(res.models);
        if (res.models.length === 0) {
          setFetchError(gt`This endpoint returned no models. Add model IDs manually below.`);
        }
      })
      .finally(() => {
        setIsFetchingModels(false);
      });
  };

  const handleTestConnection = () => {
    if (disabled || isTesting) return;
    props.onTestStateChange({
      status: "testing",
      message: null,
      passedSignature: props.testState.passedSignature,
    });
    void testConnection(props.draft).then((res) => {
      if (res.ok) {
        if (res.result?.models && res.result.models.length > 0 && fetchedModels.length === 0) {
          setFetchedModels(res.result.models);
        }
        props.onTestStateChange({
          status: "passed",
          message: res.message,
          passedSignature: res.signature,
        });
      } else {
        props.onTestStateChange({
          status: "failed",
          message: res.message,
          passedSignature: null,
        });
      }
    });
  };

  const baseUrlId = `${props.idPrefix}-custom-api-base-url`;
  const apiKeyId = `${props.idPrefix}-custom-api-key`;
  const manualModelId = `${props.idPrefix}-custom-api-add-model`;
  const expectedEndpoint =
    props.driver === "claudeAgent" ? "POST /v1/messages" : "POST /v1/responses";

  return (
    <>
      <SettingsRow
        title={<label htmlFor={baseUrlId}>{gt`Base URL`}</label>}
        description={
          props.driver === "claudeAgent" ? (
            <T>
              Anthropic Messages API endpoint (
              <code className="text-foreground">POST /v1/messages</code>). A trailing{" "}
              <code className="text-foreground">/v1</code> is normalized automatically.
            </T>
          ) : (
            <T>
              OpenAI Responses API endpoint (
              <code className="text-foreground">POST /v1/responses</code>). A trailing{" "}
              <code className="text-foreground">/v1</code> is normalized automatically.
            </T>
          )
        }
        status={
          normalizedBaseUrl && normalizedBaseUrl !== props.draft.baseUrl.trim() ? (
            <span className="font-mono text-2xs text-muted-foreground">
              {gt`Normalized: ${{ url: normalizedBaseUrl }}`}
            </span>
          ) : undefined
        }
        control={
          <Input
            id={baseUrlId}
            size="sm"
            font="mono"
            className="w-full @min-[32rem]/settings-row:w-64"
            placeholder={
              props.driver === "claudeAgent"
                ? "https://openrouter.ai/api"
                : "https://api.example.com"
            }
            spellCheck={false}
            autoComplete="off"
            disabled={disabled}
            value={props.draft.baseUrl}
            onChange={(event) => updateDraft({ baseUrl: event.target.value })}
            onBlur={() => {
              if (normalizedBaseUrl && normalizedBaseUrl !== props.draft.baseUrl) {
                updateDraft({ baseUrl: normalizedBaseUrl });
              }
            }}
          />
        }
      />

      <SettingsRow
        title={<label htmlFor={apiKeyId}>{gt`API key`}</label>}
        description={gt`Stored securely on the server and never sent back to clients.`}
        control={
          <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-64">
            <SecretSourceInput
              id={apiKeyId}
              size="sm"
              font="mono"
              className="min-w-0 flex-1"
              value={props.draft.apiKeyConfigured ? "" : props.draft.apiKey}
              configured={props.draft.apiKeyConfigured}
              placeholder={gt`Enter API key`}
              aria-label={gt`API key`}
              disabled={disabled}
              spellCheck={false}
              sources={props.secretSources}
              environmentId={props.environmentId}
              onChange={(event) => {
                const apiKey = event.target.value;
                // An emptied field goes back to the stored key.
                const apiKeyConfigured =
                  apiKey === "" && props.savedDraft?.apiKeyConfigured === true;
                updateDraft({ apiKey, apiKeyConfigured });
              }}
              onSecretChange={(secret: SecretReference | undefined) => {
                updateDraft({ apiKey: secret ?? "", apiKeyConfigured: false });
              }}
            />
          </div>
        }
      />

      <SettingsRow
        title={<label htmlFor={manualModelId}>{gt`Models`}</label>}
        description={gt`Fetch models from the endpoint or enter model IDs manually. Only these models will appear in pickers.`}
        control={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || isFetchingModels}
            onClick={handleFetchModels}
          >
            {isFetchingModels ? <Spinner size="sm" /> : <DownloadIcon className="size-3.5" />}
            {isFetchingModels ? gt`Fetching...` : gt`Fetch models`}
          </Button>
        }
      >
        <div className="mt-3 space-y-3 pb-1">
          {fetchError ? (
            <Alert variant="warning" size="compact" role="alert">
              <AlertTriangleIcon aria-hidden />
              <AlertDescription>{fetchError}</AlertDescription>
            </Alert>
          ) : null}

          {fetchedModels.length > 0 ? (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                <T>Available from endpoint (click to add or remove)</T>
              </p>
              <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-border/70 p-2">
                {fetchedModels.map((candidate) => {
                  const selected = models.includes(candidate.id);
                  return (
                    <Button
                      key={candidate.id}
                      type="button"
                      size="xs"
                      variant={selected ? "default" : "outline"}
                      disabled={disabled}
                      onClick={() => toggleModelId(candidate.id)}
                      aria-pressed={selected}
                    >
                      <span className="max-w-52 truncate font-mono text-2xs">{candidate.id}</span>
                    </Button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="flex items-center gap-2">
            <Input
              id={manualModelId}
              size="sm"
              font="mono"
              className="min-w-0 flex-1"
              placeholder={props.driver === "claudeAgent" ? "claude-sonnet-4-6" : "gpt-5.4-codex"}
              spellCheck={false}
              disabled={disabled}
              value={manualModelInput}
              onChange={(event) => setManualModelInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  addModelId(manualModelInput);
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || manualModelInput.trim().length === 0}
              onClick={() => addModelId(manualModelInput)}
            >
              <PlusIcon className="size-3.5" />
              <T>Add model</T>
            </Button>
          </div>

          {models.length > 0 ? (
            <div className="flex flex-wrap gap-1.5" aria-label={gt`Selected models`}>
              {models.map((slug) => (
                <Badge key={slug} variant="secondary" size="sm">
                  <span className="font-mono">{slug}</span>
                  {slug === defaultModel ? (
                    <span className="ms-1 text-2xs opacity-75">({gt`default`})</span>
                  ) : null}
                  {!disabled ? (
                    <button
                      type="button"
                      className="ms-1 inline-flex cursor-pointer items-center opacity-70 hover:opacity-100"
                      onClick={() => toggleModelId(slug)}
                      aria-label={gt`Remove model ${{ model: slug }}`}
                    >
                      <XIcon className="size-3" />
                    </button>
                  ) : null}
                </Badge>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>No models selected yet.</T>
            </p>
          )}
        </div>
      </SettingsRow>

      {models.length > 0 ? (
        <SettingsRow
          title={gt`Default model`}
          description={gt`Used for new threads and connection checks.`}
          control={
            <Select
              value={defaultModel}
              disabled={disabled}
              onValueChange={(value) => {
                if (value !== null) updateDraft({ defaultModel: value });
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt`Default model`}
                className="w-full @min-[32rem]/settings-row:w-64"
              >
                <SelectValue>{defaultModel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end">
                {models.map((slug) => (
                  <SelectItem key={slug} value={slug}>
                    <span className="font-mono text-xs">{slug}</span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}

      {props.driver === "claudeAgent" && models.length > 0 ? (
        <SettingsRow
          title={gt`Background model`}
          description={gt`Used for built-in Explore subagents and summaries instead of Haiku. Defaults to the default model.`}
          control={
            <Select
              value={backgroundModel || SAME_AS_DEFAULT_MODEL}
              disabled={disabled}
              onValueChange={(value) => {
                if (value === null) return;
                updateDraft({
                  backgroundModel: value === SAME_AS_DEFAULT_MODEL ? "" : value,
                });
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt`Background model`}
                className="w-full @min-[32rem]/settings-row:w-64"
              >
                <SelectValue>
                  {backgroundModel || gt`Same as default (${{ model: defaultModel }})`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end">
                <SelectItem value={SAME_AS_DEFAULT_MODEL}>
                  {gt`Same as default (${{ model: defaultModel }})`}
                </SelectItem>
                {models.map((slug) => (
                  <SelectItem key={slug} value={slug}>
                    <span className="font-mono text-xs">{slug}</span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}

      <SettingsRow
        title={gt`Connection`}
        description={
          <T>
            Verifies{" "}
            <code className="text-foreground">
              <Var>{expectedEndpoint}</Var>
            </code>{" "}
            from the server hosting the agent.
          </T>
        }
        control={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || isTesting}
              onClick={handleTestConnection}
            >
              {isTesting ? <Spinner size="sm" /> : null}
              {isTesting ? gt`Testing...` : gt`Test connection`}
            </Button>
            {props.showSaveAction && props.onSave ? (
              <Button
                type="button"
                size="sm"
                disabled={disabled || isTesting || !props.isDirty}
                onClick={props.onSave}
              >
                {props.isSaving ? gt`Saving...` : gt`Save changes`}
              </Button>
            ) : null}
          </div>
        }
      >
        {props.testState.message ? (
          <div
            ref={revealTestResult}
            hidden={props.testState.status === "passed" && !passedCurrent}
            className="mt-3 scroll-mb-5 pb-1"
          >
            <Alert
              variant={passedCurrent ? "success" : "error"}
              size="compact"
              role={passedCurrent ? "status" : "alert"}
            >
              {passedCurrent ? <CheckCircle2Icon aria-hidden /> : <AlertTriangleIcon aria-hidden />}
              <AlertDescription>{props.testState.message}</AlertDescription>
            </Alert>
          </div>
        ) : null}
      </SettingsRow>
    </>
  );
}
