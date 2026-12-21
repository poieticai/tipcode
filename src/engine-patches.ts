/**
 * Module load hook that turns the engine's own sign-in surface into Tipcode's.
 *
 * The engine ships its own provider list (OpenAI, Anthropic, ... and its own paid service, Radius). Tipcode has one
 * provider, the Tipcode account, so `/login` and `/model` must not offer the others. it has no setting for this,
 * so the few source lines that build the list are rewritten as the engine's modules load. Nothing on disk is changed.
 *
 * The engine is pinned to an exact version. Every edit must match exactly once; if an engine update moves the code, loading
 * fails loudly (and the tests fail) instead of quietly bringing the other providers back.
 */

export interface Patch {
  /** End of the file URL the patch applies to. */
  file: string;
  edits: { find: string; replace: string }[];
}

/**
 * Patches that apply in every mode: the engine's own branding. Its startup logo and onboarding text, the commands that talk
 * to the engine's services (`/bug`, `/share`, `/changelog`) and the lines in its system prompt and help that name the engine are
 * replaced or dropped, so nothing in the interface or the prompt says "the engine". Tipcode draws its own header in
 * `extensions/header.ts`.
 */
const BRAND_PATCHES: Patch[] = [
  {
    file: "/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
    edits: [
      // The engine's header (coloured logo, "The engine can explain its own features") would flash before Tipcode's own header replaces it.
      { find: "        if (this.shouldShowStartupHeader()) {", replace: "        if (false) {" },
      { find: 'if (text === "/share") {', replace: "if (false) {" },
      { find: 'if (text === "/bug" || text.startsWith("/bug ")) {', replace: "if (false) {" },
      { find: 'if (text === "/changelog") {', replace: "if (false) {" },
      { find: "Pi works best with csi-u.", replace: "Tipcode works best with csi-u." },
    ],
  },
  {
    // These commands send a session to the engine's services or show the engine's changelog; Tipcode has no such services.
    file: "/@earendil-works/pi-coding-agent/dist/core/slash-commands.js",
    edits: [
      { find: '    { name: "share", description: "Share session via a Radius artifact or a GitHub gist" },\n', replace: "" },
      { find: '    { name: "bug", description: "Report a bug to the Pi developers", argumentHint: "<description>" },\n', replace: "" },
      { find: '    { name: "changelog", description: "Show changelog entries" },\n', replace: "" },
    ],
  },
  {
    file: "/@earendil-works/pi-coding-agent/dist/core/system-prompt.js",
    edits: [
      {
        find: "You are a coding assistant running inside pi, a coding agent harness.",
        replace: "You are a coding assistant running inside Tipcode, a coding agent for the terminal.",
      },
      // The engine's docs paths do not exist in Tipcode, so the section is not added at all.
      { find: "promptSections.docs = `Pi documentation (", replace: "const unusedDocs = `Pi documentation (" },
    ],
  },
  {
    file: "/@earendil-works/pi-coding-agent/dist/modes/interactive/components/settings-selector.js",
    edits: [{ find: "instead of Pi's drawn cursor", replace: "instead of the drawn cursor" }],
  },
  {
    file: "/@earendil-works/pi-coding-agent/dist/cli/args.js",
    edits: [
      { find: "update [source|self|pi]   Update pi, extensions, or model catalogs", replace: "update [source|self]     Update Tipcode, extensions, or model catalogs" },
      // Environment variables for features Tipcode removed (the engine's self-update and /share); they would only name the engine.
      { find: "  PI_SELF_UPDATE_COMMAND           - Command pi update runs to update pi itself ({packageName}, {version}, {installSpec})\n", replace: "" },
      { find: "  PI_SHARE_VIEWER_URL              - Base URL for /share command (default: https://pi.dev/session/)\n", replace: "" },
    ],
  },
];

export const PATCHES: Patch[] = [
  ...BRAND_PATCHES,
  {
    // No built-in providers: the only one is the Tipcode provider added by our extension.
    file: "/@earendil-works/pi-coding-agent/dist/core/model-runtime.js",
    edits: [
      { find: "...builtinProviderCatalog.builtinProviders(),", replace: "" },
      { find: "builtinProviderCatalog.googleAiUltraProvider(PI_GOOGLE_AI_ULTRA_CLIENT),", replace: "" },
    ],
  },
  {
    // `/login` goes straight to the one account sign-in instead of asking for a method and a provider.
    file: "/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
    edits: [
      {
        find: "        if (!providerRef) {\n            this.showLoginAuthTypeSelector();\n            return;\n        }",
        replace:
          "        if (!providerRef) {\n            const accounts = this.getLoginProviderOptions(\"oauth\");\n            if (accounts.length === 1) {\n                await this.startProviderLogin(accounts[0]);\n                return;\n            }\n            this.showLoginAuthTypeSelector();\n            return;\n        }",
      },
    ],
  },
  {
    // After sign-in the engine picks the provider's default model; ours is the free one every account has.
    file: "/@earendil-works/pi-coding-agent/dist/core/model-resolver.js",
    edits: [{ find: '    radius: "deepseek-v4.1-flash",', replace: '    tipcode: "free",' }],
  },
  {
    file: "/@earendil-works/pi-coding-agent/dist/core/auth-guidance.js",
    edits: [{ find: '"Use /login to log into a provider via OAuth or API key. See:",', replace: '"Use /login to sign in to your Tipcode account. See:",' }],
  },
];

/** The providers BYOK mode offers next to the Tipcode account. Add an id here to support another one. */
export const BYOK_PROVIDER_IDS: readonly string[] = ["openrouter", "opencode", "opencode-go"];

/**
 * BYOK mode (`tipcode byok on`): a person can use their own key from a few providers (OpenRouter and OpenCode for
 * now, see BYOK_PROVIDER_IDS) next to the Tipcode account. All other the engine providers, its subscription sign-ins and its
 * paid Radius service stay hidden: they are not supported, and Radius would send sessions to a third party Tipcode
 * does not run. `/login` and the help text stay the engine's own.
 */
export const BYOK_PATCHES: Patch[] = [
  {
    file: "/@earendil-works/pi-coding-agent/dist/core/model-runtime.js",
    edits: [
      {
        find: "...builtinProviderCatalog.builtinProviders(),",
        replace: `...builtinProviderCatalog.builtinProviders().filter((provider) => ${JSON.stringify(BYOK_PROVIDER_IDS)}.includes(provider.id)),`,
      },
      { find: "builtinProviderCatalog.googleAiUltraProvider(PI_GOOGLE_AI_ULTRA_CLIENT),", replace: "" },
    ],
  },
  ...BRAND_PATCHES,
  // The default model after a Tipcode sign-in is still the free one.
  ...PATCHES.filter((p) => p.file.endsWith("/core/model-resolver.js")),
];

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Applies the patches that belong to `url` to `source`; returns it unchanged for any other file. */
export function patchSource(url: string, source: string, byok = false): string {
  let out = source;
  for (const patch of byok ? BYOK_PATCHES : PATCHES) {
    if (!url.endsWith(patch.file)) continue;
    for (const edit of patch.edits) {
      const n = occurrences(out, edit.find);
      if (n !== 1) throw new Error(`Tipcode: expected one match in ${patch.file} but found ${n}. Was the engine updated? Re-check src/engine-patches.ts.`);
      out = out.replace(edit.find, () => edit.replace);
    }
  }
  return out;
}

type LoadResult = { format?: string | null; source?: string | ArrayBuffer | Uint8Array | null; shortCircuit?: boolean };
type NextLoad = (url: string, context: unknown) => Promise<LoadResult>;

let byokMode = false;

/** Called by Node with the `data` given to `register()`, on the hooks thread. */
export function initialize(data?: { byok?: boolean }): void {
  byokMode = data?.byok === true;
}

export async function load(url: string, context: unknown, nextLoad: NextLoad): Promise<LoadResult> {
  const result = await nextLoad(url, context);
  if (!(byokMode ? BYOK_PATCHES : PATCHES).some((p) => url.endsWith(p.file)) || result.source == null) return result;
  const text = typeof result.source === "string" ? result.source : Buffer.from(result.source as Uint8Array).toString("utf8");
  return { ...result, source: patchSource(url, text, byokMode) };
}
