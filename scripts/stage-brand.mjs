#!/usr/bin/env node
// Builds `brand/`: the folder PI_PACKAGE_DIR points at. The engine reads its name, config folder (.tipcode)
// and version from this package.json, and its themes and export template from dist/ under it.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const brand = join(root, "brand");
const ownPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

// import.meta.resolve gives .../dist/index.js of the agent engine package
const engineEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const engineDist = dirname(engineEntry);

rmSync(brand, { recursive: true, force: true });
mkdirSync(brand, { recursive: true });

writeFileSync(
  join(brand, "package.json"),
  `${JSON.stringify({ name: ownPkg.name, version: ownPkg.version, type: "module", piConfig: ownPkg.piConfig }, null, 2)}\n`,
);
writeFileSync(join(brand, "README.md"), "# Tipcode\n\nA coding agent for your terminal that costs cents. Open source (MIT). Third-party credits are in THIRD_PARTY_NOTICES.md.\n");
writeFileSync(join(brand, "CHANGELOG.md"), "# Changelog\n\n## 0.1.0\n\nFirst release.\n");

// The engine's messages point at docs/providers.md and docs/models.md under the package folder. Ours say what applies here.
mkdirSync(join(brand, "docs"), { recursive: true });
writeFileSync(
  join(brand, "docs", "providers.md"),
  "# Signing in\n\nTipcode has one model provider: your Tipcode account.\n\nRun `tipcode login` (or `/login` inside the app), check that the code on the page matches the one in the terminal, and approve it in your browser. The key is stored in `~/.tipcode/agent/auth.json` and can be revoked any time from the Devices page in the dashboard.\n",
);
writeFileSync(
  join(brand, "docs", "models.md"),
  "# Models\n\nThe models you can use depend on your account and are listed by `/model` after you sign in. The free model needs no payment method; paid models use your plan's allowance. `/usage` shows what is left.\n",
);

for (const sub of ["modes/interactive/theme", "modes/interactive/assets", "core/export-html"]) {
  cpSync(join(engineDist, sub), join(brand, "dist", sub), { recursive: true });
}
console.log(`staged ${brand}`);
