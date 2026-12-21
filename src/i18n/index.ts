import de from "./locales/de.json" with { type: "json" };
import en from "./locales/en.json" with { type: "json" };
import es from "./locales/es.json" with { type: "json" };
import fr from "./locales/fr.json" with { type: "json" };
import ptBR from "./locales/pt-BR.json" with { type: "json" };
import tr from "./locales/tr.json" with { type: "json" };
import { detectLanguage, type Language } from "../lang.ts";
import { readSettings } from "../settings.ts";

export type Key = keyof typeof en;
type Catalog = Record<Key, string>;

const CATALOGS: Record<Language, Catalog> = { en, tr, de, es, fr, "pt-BR": ptBR } as Record<Language, Catalog>;

let current: Language | undefined;

export function currentLanguage(): Language {
  current ??= detectLanguage(readSettings().language, process.env, Intl.DateTimeFormat().resolvedOptions().locale);
  return current;
}

export function setLanguage(lang: Language): void {
  current = lang;
}

/** Looks a message up in the current language, falls back to English, and fills `{name}` placeholders. */
export function t(key: Key, vars: Record<string, string | number> = {}, lang: Language = currentLanguage()): string {
  const template = CATALOGS[lang][key] ?? en[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole));
}
