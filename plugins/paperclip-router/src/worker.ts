import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import { routeAiConnection } from "./policy.js";

// Stateless: every answer is computed from the host's request, so a restart
// or a second worker changes nothing.
const plugin = definePlugin({
  async setup(ctx) {
    ctx.logger.info("heimdall-paperclip-router ready");
  },
  async onHealth() {
    return { status: "ok", message: "Heimdall connection pool router ready" };
  },
  async onRouteAiConnection(request) {
    return routeAiConnection(request);
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
