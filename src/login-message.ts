import { apiUrl } from "./config.ts";
import { t } from "./i18n/index.ts";
import { LoginError } from "./login.ts";

/** What to tell the person when sign-in did not work. */
export function loginMessage(e: unknown): string {
  if (e instanceof LoginError) {
    switch (e.reason) {
      case "denied":
        return t("login.denied");
      case "expired":
        return t("login.expired");
      case "too_many_devices":
        return t("login.tooManyDevices");
      case "cancelled":
        return t("login.cancelled");
      default:
        return unreachable();
    }
  }
  return unreachable();
}

/** Names the address that did not answer, so a wrong TIPCODE_API_URL or an outdated install is easy to spot. */
function unreachable(): string {
  return `${t("login.unavailable")} (${apiUrl()})`;
}
