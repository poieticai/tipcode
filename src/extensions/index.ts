import type { InlineExtension } from "@earendil-works/pi-coding-agent";

import background from "./background.ts";
import branch from "./branch.ts";
import browser from "./browser.ts";
import capabilities from "./capabilities.ts";
import commands from "./commands.ts";
import header from "./header.ts";
import image from "./image.ts";
import memory from "./memory.ts";
import permissions from "./permissions.ts";
import plan from "./plan.ts";
import provider from "./provider.ts";
import question from "./question.ts";
import subagent from "./subagent.ts";
import todo from "./todo.ts";

/** Everything Tipcode adds on top of the engine. */
export const extensions: InlineExtension[] = [
  { name: "tipcode-provider", factory: provider, hidden: true },
  { name: "tipcode-background", factory: (ext) => background(ext), hidden: true },
  { name: "tipcode-browser", factory: (ext) => browser(ext), hidden: true },
  { name: "tipcode-image", factory: image, hidden: true },
  { name: "tipcode-subagent", factory: subagent, hidden: true },
  { name: "tipcode-branch", factory: branch, hidden: true },
  { name: "tipcode-permissions", factory: permissions, hidden: true },
  { name: "tipcode-question", factory: question, hidden: true },
  { name: "tipcode-todo", factory: todo, hidden: true },
  { name: "tipcode-plan", factory: plan, hidden: true },
  { name: "tipcode-commands", factory: commands, hidden: true },
  { name: "tipcode-capabilities", factory: capabilities, hidden: true },
  { name: "tipcode-memory", factory: memory, hidden: true },
  { name: "tipcode-header", factory: header, hidden: true },
];
