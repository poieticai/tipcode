import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { ApiError, fetchModels, type ApiModel } from "../api.ts";
import { storedKey } from "../auth.ts";
import { apiUrl, LOCKED_MODEL_MARK, PRODUCT, PROVIDER_ID } from "../config.ts";
import { t } from "../i18n/index.ts";
import { CREDENTIAL_LIFETIME_MS, deviceLogin } from "../login.ts";
import { loginMessage } from "../login-message.ts";
import { fetchOpenCodeModels, OPENCODE_ENDPOINTS, type OpenCodeProviderId } from "../opencode-models.ts";
import { byokEnabled } from "../settings.ts";

/** The engine's model description for one of ours. Prices from the API are micro-USD per million tokens; the engine wants USD. */
export function toPiModel(m: ApiModel) {
  const usd = (micros: number) => micros / 1_000_000;
  return {
    id: m.id,
    name: (m.available === false ? LOCKED_MODEL_MARK : "") + (m.free ? `${m.display_name} (${t("provider.freeTag")})` : m.display_name),
    reasoning: false,
    input: ["text" as const],
    cost: { input: usd(m.price_in_per_mtok), output: usd(m.price_out_per_mtok), cacheRead: usd(m.price_cache_per_mtok), cacheWrite: 0 },
    contextWindow: m.context_window,
    maxTokens: m.max_output_tokens,
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, supportsUsageInStreaming: true, maxTokensField: "max_tokens" as const },
  };
}

/** Signs in with the browser (device code) and serves the models the account may use. */
export default async function provider(ext: ExtensionAPI): Promise<void> {
  async function models(key: string | undefined, signal?: AbortSignal) {
    if (!key) return [];
    try {
      return (await fetchModels(key, signal)).map(toPiModel);
    } catch (e) {
      // An expired or revoked key, or no network: start without models; /login or a retry fixes it.
      if (e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 0 || e.status >= 500)) return [];
      throw e;
    }
  }

  ext.registerProvider(PROVIDER_ID, {
    name: PRODUCT,
    baseUrl: `${apiUrl()}/v1`,
    api: "openai-completions",
    models: await models(storedKey(), AbortSignal.timeout(5_000)),
    async refreshModels(context) {
      const credential = context.credential as { access?: string; key?: string } | undefined;
      return models(credential?.access ?? credential?.key ?? storedKey(), context.signal);
    },
    oauth: {
      name: t("provider.loginName", { product: PRODUCT }),
      async login(callbacks) {
        try {
          const key = await deviceLogin({
            signal: callbacks.signal,
            onCode: (info) =>
              callbacks.onDeviceCode({ userCode: info.userCode, verificationUri: info.url, intervalSeconds: 5, expiresInSeconds: info.expiresInSeconds }),
          });
          return { access: key, refresh: key, expires: Date.now() + CREDENTIAL_LIFETIME_MS };
        } catch (e) {
          throw new Error(loginMessage(e));
        }
      },
      // A device key does not expire by itself; revoking it in the dashboard is what ends it.
      async refreshToken(credentials) {
        return { ...credentials, expires: Date.now() + CREDENTIAL_LIFETIME_MS };
      },
      getApiKey: (credentials) => credentials.access,
    },
  });

  if (byokEnabled()) {
    const ocIds: OpenCodeProviderId[] = ["opencode", "opencode-go"];
    await Promise.allSettled(
      ocIds.map(async (id) => {
        const list = await fetchOpenCodeModels(id, AbortSignal.timeout(5_000));
        if (list.length === 0) return;
        ext.registerProvider(id, {
          baseUrl: OPENCODE_ENDPOINTS[id].defaultBaseUrl,
          models: list,
          async refreshModels(context) {
            return fetchOpenCodeModels(id, context.signal);
          },
        });
      }),
    );
  }
}
