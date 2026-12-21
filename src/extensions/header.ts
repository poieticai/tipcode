import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { storedKey } from "../auth.ts";
import { PRODUCT } from "../config.ts";
import { t } from "../i18n/index.ts";

/**
 * Replaces the engine's startup header (its logo and tips) with Tipcode's, and keeps the engine from reaching its vendor
 * on its own. bin.ts sets PI_OFFLINE so that the engine's startup skips the version check and model catalog
 * refresh; once the engine has read it, it is cleared again so the one-time download of the `fd` and `rg`
 * helpers (file search) from their GitHub releases still works.
 */
export default function header(ext: ExtensionAPI): void {
  delete process.env.PI_OFFLINE;

  ext.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setHeader((_tui, theme) => ({
      render(): string[] {
        const lines = ["", `${theme.fg("accent", theme.bold(PRODUCT))}${theme.fg("dim", ` v${VERSION}`)}  ${theme.fg("muted", t("header.tagline"))}`, theme.fg("dim", t("header.keys"))];
        if (!storedKey()) lines.push("", theme.fg("warning", t("header.signIn")));
        lines.push("");
        return lines;
      },
      invalidate() {},
    }));
  });
}
