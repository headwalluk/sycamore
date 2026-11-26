/**
 * Tests for the MQTT activity publisher (M39) against an embedded aedes
 * broker. Covers topic mapping, payloads, and the retained `state`
 * topic (a late subscriber must learn the current busy/idle state).
 * See src/activity/mqtt-publisher.ts + src/mqtt/client.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:net";
import { createBroker } from "aedes";
import mqtt, { type MqttClient } from "mqtt";

type Broker = ReturnType<typeof createBroker>;
import { connectMqtt, type MqttConnection } from "../src/mqtt/client.js";
import { attachMqttPublisher } from "../src/activity/mqtt-publisher.js";
import { ActivityTracker, type TurnParams } from "../src/activity/tracker.js";

const PARAMS: TurnParams = {
  flow: "conversation",
  model: "haiku",
  contact: "Sam",
  trigger: "human",
  conversationId: "c1",
};

describe("attachMqttPublisher (aedes broker)", () => {
  let broker: Broker;
  let server: Server;
  let url: string;
  let conn: MqttConnection | null = null;
  const subs: MqttClient[] = [];

  beforeEach(async () => {
    broker = createBroker();
    server = createServer(broker.handle);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    url = `mqtt://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    for (const s of subs) await new Promise<void>((r) => s.end(true, {}, () => r()));
    subs.length = 0;
    if (conn) await conn.close();
    conn = null;
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => broker.close(() => r()));
  });

  async function subscribe(
    topic: string,
    onMsg: (topic: string, payload: string) => void,
  ): Promise<void> {
    const c = mqtt.connect(url);
    subs.push(c);
    await new Promise<void>((resolve, reject) => {
      c.on("connect", () => c.subscribe(topic, (err) => (err ? reject(err) : resolve())));
      c.on("error", reject);
    });
    c.on("message", (t, p) => onMsg(t, p.toString()));
  }

  async function waitConnected(connection: MqttConnection): Promise<void> {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (connection.isConnected()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("mqtt connection did not connect");
  }

  it("publishes state transitions and per-turn events to the right topics", async () => {
    const received: Array<{ topic: string; payload: string }> = [];
    await subscribe("sycamore/test/#", (topic, payload) => received.push({ topic, payload }));

    conn = connectMqtt({ brokerUrl: url });
    await waitConnected(conn);

    const tracker = new ActivityTracker();
    attachMqttPublisher(tracker, conn, { topicPrefix: "sycamore/test", qos: 0 });

    tracker.beginTurn(PARAMS).end("completed");

    await vi.waitFor(() => {
      expect(received.filter((m) => m.topic === "sycamore/test/turn/start")).toHaveLength(1);
      expect(received.filter((m) => m.topic === "sycamore/test/turn/end")).toHaveLength(1);
      expect(received.filter((m) => m.topic === "sycamore/test/state")).toHaveLength(2);
    });

    const states = received
      .filter((m) => m.topic === "sycamore/test/state")
      .map((m) => JSON.parse(m.payload).state);
    expect(states).toEqual(["busy", "idle"]);

    const start = received.find((m) => m.topic === "sycamore/test/turn/start");
    expect(JSON.parse(start?.payload ?? "{}")).toMatchObject({
      flow: "conversation",
      contact: "Sam",
    });

    const end = received.find((m) => m.topic === "sycamore/test/turn/end");
    expect(JSON.parse(end?.payload ?? "{}").outcome).toBe("completed");
  });

  it("retains the state topic so a late subscriber learns the current state", async () => {
    conn = connectMqtt({ brokerUrl: url });
    await waitConnected(conn);

    const tracker = new ActivityTracker();
    attachMqttPublisher(tracker, conn, { topicPrefix: "sycamore/test", qos: 0 });

    // Go busy and stay busy (no end()), then let the retained publish land.
    tracker.beginTurn(PARAMS);
    await new Promise((r) => setTimeout(r, 100));

    // A subscriber connecting now must immediately receive the retained busy state.
    const got: string[] = [];
    await subscribe("sycamore/test/state", (unusedT, payload) =>
      got.push(JSON.parse(payload).state),
    );

    await vi.waitFor(() => expect(got).toContain("busy"));
  });
});
