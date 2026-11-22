import { describe, it, expect } from "vitest";
import { buildServer } from "../src/http/server.js";

describe("smoke", () => {
  it("responds to GET /health", async () => {
    const server = await buildServer();
    try {
      const response = await server.inject({ method: "GET", url: "/health" });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { status: string; uptime_seconds: number };
      expect(body.status).toBe("ok");
      expect(typeof body.uptime_seconds).toBe("number");
    } finally {
      await server.close();
    }
  });

  it("responds to GET /", async () => {
    const server = await buildServer();
    try {
      const response = await server.inject({ method: "GET", url: "/" });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { name: string; version: string; status: string };
      expect(body.name).toBe("sycamore");
      expect(body.status).toBe("ok");
    } finally {
      await server.close();
    }
  });
});
