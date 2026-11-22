import type { FastifyInstance } from "fastify";

export async function healthRoute(server: FastifyInstance): Promise<void> {
  server.get("/health", async () => ({
    status: "ok",
    uptime_seconds: Math.round(process.uptime()),
  }));
}
