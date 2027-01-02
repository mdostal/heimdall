import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const manifest: PaperclipPluginManifestV1 = {
  id: "pantheon.heimdall-paperclip-router",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Heimdall connection pool",
  description: "Routes each task to the first pool account with headroom, spills over in your order, and waits for the earliest reset when all are used up.",
  author: "Pantheon",
  categories: ["connector"],
  capabilities: ["ai.connections.route"],
  aiConnectionRouter: {
    name: "Heimdall connection pool",
    description: "Uses your accounts in the order you set: the first with headroom takes the task, the next takes over at the threshold, and tasks wait for the earliest reset when every account is used up.",
  },
  entrypoints: {
    worker: "./dist/worker.js",
  },
};

export default manifest;
