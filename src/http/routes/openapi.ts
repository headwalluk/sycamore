/**
 * GET /openapi.json — OpenAPI 3.1 specification.
 *
 * Returns a static spec describing the public API surface. Updated
 * manually as endpoints are added. The version field is pulled from
 * constants so it stays in sync with the project version.
 */

import type { FastifyInstance } from "fastify";
import { PROJECT } from "../../constants.js";

function buildSpec(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Sycamore API",
      version: PROJECT.VERSION,
      description:
        "Self-hosted, always-on AI agent. " +
        "This API provides event ingestion and system status endpoints.",
    },
    servers: [
      {
        url: "/",
        description: "This node",
      },
    ],
    paths: {
      "/": {
        get: {
          summary: "Landing page / status",
          description:
            "Returns an HTML landing page for browsers or a JSON status " +
            "object for scripts (content negotiation via Accept header).",
          operationId: "getRoot",
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      name: { type: "string", example: "sycamore" },
                      version: { type: "string", example: PROJECT.VERSION },
                      status: { type: "string", example: "ok" },
                    },
                  },
                },
                "text/html": {
                  schema: { type: "string" },
                },
              },
            },
          },
        },
      },
      "/health": {
        get: {
          summary: "Health check",
          operationId: "getHealth",
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      status: { type: "string", example: "ok" },
                      uptime_seconds: { type: "integer", example: 3600 },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/openapi.json": {
        get: {
          summary: "OpenAPI specification",
          operationId: "getOpenApiSpec",
          responses: {
            "200": {
              description: "The OpenAPI 3.1 specification for this API",
              content: {
                "application/json": {
                  schema: { type: "object" },
                },
              },
            },
          },
        },
      },
      "/events": {
        post: {
          summary: "Ingest an event",
          description:
            "Push an event into the agent's trigger queue. Requires a " +
            "bearer token with the events.post scope.",
          operationId: "postEvent",
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["kind"],
                  properties: {
                    kind: {
                      type: "string",
                      description:
                        "Event kind identifier (e.g. cpu_alert, deploy, mail_arrived). " +
                        "Trimmed; at most about 50 tokens.",
                      minLength: 1,
                      example: "cpu_alert",
                    },
                    source: {
                      type: "string",
                      description: "Origin system or hostname. Trimmed; at most about 50 tokens.",
                      minLength: 1,
                      example: "web5.example.com",
                    },
                    metadata: {
                      type: "object",
                      description:
                        "Arbitrary key-value metadata for the event. Shown to the agent as JSON, " +
                        "so at most about 2000 tokens.",
                      additionalProperties: true,
                      example: { hostname: "web5", cpu_percent: 98, duration_seconds: 120 },
                    },
                    conversation_id: {
                      type: "string",
                      format: "uuid",
                      description:
                        "Optional conversation to target. If omitted, the " +
                        "event goes to the principal's default conversation.",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "202": {
              description: "Event accepted and queued",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      trigger_id: { type: "string", format: "uuid" },
                      status: { type: "string", example: "queued" },
                    },
                  },
                },
              },
            },
            "400": {
              description: "Invalid request body",
            },
            "401": {
              description: "Missing or invalid bearer token",
            },
            "403": {
              description: "Insufficient scope",
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "API key issued via `sycamore apikey issue`. " + "Format: syc_dev_... or syc_live_...",
        },
      },
    },
  };
}

export async function openApiRoute(server: FastifyInstance): Promise<void> {
  server.get("/openapi.json", async (unusedRequest, reply) => {
    void reply.type("application/json; charset=utf-8");
    return buildSpec();
  });
}
