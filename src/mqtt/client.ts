/**
 * Shared MQTT client (M39).
 *
 * A thin wrapper over MQTT.js providing connection-lifecycle logging, a
 * fire-and-forget publish helper, and graceful shutdown. Resilient to a
 * broker that is down at startup: MQTT.js reconnects in the background,
 * and publishes attempted while offline are dropped (QoS 0 semantics)
 * with a debounced warning rather than buffered indefinitely — a
 * telemetry publish must never block or queue unboundedly.
 *
 * Deliberately transport-generic (no activity-specific knowledge) so
 * M18's inbound MQTT gateway can reuse the same connection module.
 */

import mqtt, { type MqttClient, type IClientOptions } from "mqtt";
import { log } from "../lib/log.js";

export interface MqttClientConfig {
  brokerUrl: string;
  username?: string;
  password?: string;
  /** Optional client id; MQTT.js generates one when omitted. */
  clientId?: string;
  /** Reconnect interval in ms. */
  reconnectPeriodMs?: number;
}

export interface PublishOptions {
  qos?: 0 | 1 | 2;
  retain?: boolean;
}

export interface MqttConnection {
  publish(topic: string, payload: string, opts?: PublishOptions): void;
  isConnected(): boolean;
  close(): Promise<void>;
}

const DEFAULT_RECONNECT_MS = 5000;
const CONNECT_TIMEOUT_MS = 10000;

export function connectMqtt(config: MqttClientConfig): MqttConnection {
  const options: IClientOptions = {
    username: config.username,
    password: config.password,
    clientId: config.clientId,
    reconnectPeriod: config.reconnectPeriodMs ?? DEFAULT_RECONNECT_MS,
    connectTimeout: CONNECT_TIMEOUT_MS,
  };

  const client: MqttClient = mqtt.connect(config.brokerUrl, options);
  let connected = false;
  let warnedOffline = false;

  client.on("connect", () => {
    connected = true;
    warnedOffline = false;
    log.info("mqtt: connected", { broker: config.brokerUrl });
  });
  client.on("reconnect", () => {
    log.debug("mqtt: reconnecting", { broker: config.brokerUrl });
  });
  client.on("offline", () => {
    connected = false;
    log.warn("mqtt: offline", { broker: config.brokerUrl });
  });
  client.on("error", (err) => {
    log.warn("mqtt: client error", { broker: config.brokerUrl, error: err });
  });
  client.on("close", () => {
    connected = false;
  });

  return {
    publish(topic, payload, opts) {
      if (!connected) {
        // Debounce: one warning per offline stretch, reset on reconnect,
        // so per-turn publishes don't spam the log while the broker is down.
        if (!warnedOffline) {
          log.warn("mqtt: dropping publish while disconnected", {
            broker: config.brokerUrl,
            topic,
          });
          warnedOffline = true;
        }
        return;
      }
      client.publish(
        topic,
        payload,
        { qos: opts?.qos ?? 0, retain: opts?.retain ?? false },
        (err) => {
          if (err) log.warn("mqtt: publish failed", { topic, error: err });
        },
      );
    },
    isConnected() {
      return connected;
    },
    close() {
      return new Promise<void>((resolve) => {
        client.end(false, {}, () => resolve());
      });
    },
  };
}
