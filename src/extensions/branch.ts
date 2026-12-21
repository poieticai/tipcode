import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { t } from "../i18n/index.ts";

/**
 * `/branch [entry id]`: continue from an earlier point of the conversation in a new session. The new session
 * is a copy of the history up to and including that entry and records the old one as its parent, so the
 * desktop app can show it underneath the session it came from. Without an id the branch starts at the end.
 */
export default function branch(ext: ExtensionAPI): void {
  ext.registerCommand("branch", {
    description: t("branch.commandDescription"),
    handler: async (args, ctx) => {
      await ctx.waitForIdle();
      const target = args.trim() || ctx.sessionManager.getLeafId();
      if (!target) {
        ctx.ui.notify(t("branch.nothing"), "warning");
        return;
      }
      try {
        const out = await ctx.fork(target, {
          position: "at",
          withSession: async (next) => {
            next.ui.notify(t("branch.created"), "info");
          },
        });
        if (out.cancelled) ctx.ui.notify(t("branch.cancelled"), "warning");
      } catch (e) {
        ctx.ui.notify(t("branch.failed", { message: e instanceof Error ? e.message : String(e) }), "error");
      }
    },
  });
}
