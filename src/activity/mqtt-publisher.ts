/**
 * MQTT publisher consumer for activity signals (M39).
 *
 * Maps each ActivitySignal to an MQTT topic under a configurable prefix:
 *
 *   <prefix>/state        retained   {"state":"busy"|"idle","since":"<ts>"}
 *   <prefix>/turn/start   event      {flow, model, contact, trigger, ...}
 *   <prefix>/turn/end     event      {... outcome, durationMs}
 *
 * The retained `state` topic is the point of using MQTT for the coarse
 * busy/idle state: a subscriber connecting at any time immediately
 * receives the current state, so a restarted panel/LED daemon re-syncs
 * instantly. `turn.*` are fire-and-forget events (not retained).
 */

import { log } from "../lib/log.js";
import { ACTIVITY_SIGNAL_EVENT, type ActivitySignal, type ActivityTracker } from "./tracker.js";
import type { MqttConnection } from "../mqtt/client.js";

export interface MqttPublisherConfig {
  /** Topic prefix, e.g. "sycamore/zee". Trailing slashes are trimmed. */
  topicPrefix: string;
  qos: 0 | 1 | 2;
}

/** Subscribe an MQTT-publishing consumer to the tracker. */
export function attachMqttPublisher(
  tracker: ActivityTracker,
  connection: MqttConnection,
  config: MqttPublisherConfig,
): void {
  const prefix = config.topicPrefix.replace(/\/+$/, "");

  tracker.on(ACTIVITY_SIGNAL_EVENT, (signal: ActivitySignal) => {
    switch (signal.event) {
      case "activity.busy":
      case "activity.idle": {
        const state = signal.event === "activity.busy" ? "busy" : "idle";
        connection.publish(`${prefix}/state`, JSON.stringify({ state, since: signal.ts }), {
          qos: config.qos,
          retain: true,
        });
        break;
      }
      case "turn.start":
        connection.publish(`${prefix}/turn/start`, JSON.stringify(signal.turn ?? {}), {
          qos: config.qos,
        });
        break;
      case "turn.end":
        connection.publish(`${prefix}/turn/end`, JSON.stringify(signal.turn ?? {}), {
          qos: config.qos,
        });
        break;
    }
  });

  log.info("activity: mqtt publisher attached", { topicPrefix: prefix });
}
