import Fastify, { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import { log } from "../lib/log.js";
import { rootRoute, type RootRouteDeps } from "./routes/root.js";
import { healthRoute } from "./routes/health.js";
import { openApiRoute } from "./routes/openapi.js";

/**
 * Builds a Fastify server wired into the project logger.
 *
 * Fastify's built-in pino logger is disabled. All request, response, and
 * error logging goes through `src/lib/log.ts` via hooks, keeping output in
 * the project's human-readable format. See CLAUDE.md §"Logging > Fastify
 * integration".
 *
 * @param extraRoutes — additional route plugins to register (e.g., /events).
 */
export async function buildServer(
  extraRoutes: FastifyPluginAsync[] = [],
  rootDeps: RootRouteDeps = {},
): Promise<FastifyInstance> {
  // `logger: false` already silences Fastify's own request lines; the
  // hooks below write them through the project logger instead.
  const server = Fastify({
    logger: false,
  });

  server.addHook("onRequest", async (request) => {
    log.debug("incoming request", {
      method: request.method,
      url: request.url,
    });
  });

  server.addHook("onResponse", async (request, reply) => {
    log.info("request completed", {
      method: request.method,
      url: request.url,
      status: reply.statusCode,
      duration_ms: Math.round(reply.elapsedTime * 100) / 100,
    });
  });

  server.setErrorHandler((error, request, reply) => {
    const message = error instanceof Error ? error.message : String(error);
    log.error("request error", {
      method: request.method,
      url: request.url,
      error: message,
    });
    void reply.status(500).send({ error: "internal server error" });
  });

  await server.register(rootRoute(rootDeps));
  await server.register(healthRoute);
  await server.register(openApiRoute);

  for (const route of extraRoutes) {
    await server.register(route);
  }

  return server;
}
