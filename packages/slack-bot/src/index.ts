import app from "./app";
import { consumeSlackCompletions } from "./completion/consumer";
import { withControlPlane } from "./control-plane-env";
import type { Env } from "./types";

export default {
  fetch: (request: Request, env: Env, ctx?: Parameters<typeof app.fetch>[2]) =>
    app.fetch(request, withControlPlane(env), ctx),
  queue: (batch: MessageBatch<unknown>, env: Env) =>
    consumeSlackCompletions(batch, withControlPlane(env)),
};
