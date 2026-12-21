import assert from "node:assert/strict";
import { test } from "node:test";

import { detectLanguage, matchLanguage } from "../src/lang.ts";

test("locale tags map to the supported languages", () => {
  assert.equal(matchLanguage("tr_TR.UTF-8"), "tr");
  assert.equal(matchLanguage("de_AT"), "de");
  assert.equal(matchLanguage("es-MX"), "es");
  assert.equal(matchLanguage("fr_CA.UTF-8@euro"), "fr");
  assert.equal(matchLanguage("pt_PT"), "pt-BR");
  assert.equal(matchLanguage("pt-BR"), "pt-BR");
  assert.equal(matchLanguage("en_GB"), "en");
  assert.equal(matchLanguage("ja_JP"), undefined);
  assert.equal(matchLanguage("C"), undefined);
  assert.equal(matchLanguage("POSIX"), undefined);
  assert.equal(matchLanguage(undefined), undefined);
});

test("saved choice beats TIPCODE_LANG beats the environment; English is the default", () => {
  assert.equal(detectLanguage("fr", { TIPCODE_LANG: "de", LANG: "tr_TR.UTF-8" }), "fr");
  assert.equal(detectLanguage(undefined, { TIPCODE_LANG: "de", LANG: "tr_TR.UTF-8" }), "de");
  assert.equal(detectLanguage(undefined, { LC_ALL: "es_ES.UTF-8", LANG: "tr_TR.UTF-8" }), "es");
  assert.equal(detectLanguage(undefined, { LANGUAGE: "pt_BR:en", LANG: "C" }), "pt-BR");
  assert.equal(detectLanguage(undefined, { LANG: "C" }, "tr-TR"), "tr");
  assert.equal(detectLanguage(undefined, {}, "ja-JP"), "en");
  assert.equal(detectLanguage(undefined, {}), "en");
});
