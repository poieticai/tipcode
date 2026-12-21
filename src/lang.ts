export const LANGUAGES = ["en", "tr", "de", "es", "fr", "pt-BR"] as const;
export type Language = (typeof LANGUAGES)[number];

export const LANGUAGE_NAMES: Record<Language, string> = {
  en: "English",
  tr: "Türkçe",
  de: "Deutsch",
  es: "Español",
  fr: "Français",
  "pt-BR": "Português (Brasil)",
};

/** Maps a locale tag such as `tr_TR.UTF-8`, `pt-PT` or `de` to a supported language, or undefined. */
export function matchLanguage(tag: string | undefined): Language | undefined {
  if (!tag) return undefined;
  const cleaned = tag.split(".")[0]?.split("@")[0]?.replace(/_/g, "-").trim();
  if (!cleaned || cleaned === "C" || cleaned === "POSIX") return undefined;
  const base = cleaned.split("-")[0]?.toLowerCase();
  switch (base) {
    case "en":
      return "en";
    case "tr":
      return "tr";
    case "de":
      return "de";
    case "es":
      return "es";
    case "fr":
      return "fr";
    case "pt":
      return "pt-BR";
    default:
      return undefined;
  }
}

/**
 * Order: the saved choice, TIPCODE_LANG, then the usual POSIX variables (LC_ALL, LC_MESSAGES, LANG,
 * and LANGUAGE's first entry), then the runtime's locale. English when nothing matches.
 */
export function detectLanguage(saved?: string, env: NodeJS.ProcessEnv = process.env, runtimeLocale?: string): Language {
  const candidates = [saved, env.TIPCODE_LANG, env.LC_ALL, env.LC_MESSAGES, env.LANGUAGE?.split(":")[0], env.LANG, runtimeLocale];
  for (const c of candidates) {
    const m = matchLanguage(c);
    if (m) return m;
  }
  return "en";
}
