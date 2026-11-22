# Activity signals: reacting when the agent is working

Sycamore can emit **activity signals** as it moves between idle and working, so things outside the process can react: light up an LED on a front panel while the agent is thinking, log activity to an API, flip a status indicator, play a sound. The driving example is the Raspberry Pi enclosure: animated LEDs while Sycamore works, steady when idle.

> **Direction.** These are _outbound_ signals: Sycamore announcing that it is working. They are the opposite of the trigger/event system (which is how things tell Sycamore to _do_ something). Activity signals never feed back into the agent. Wiring one to a noisy script can't change what the agent does.

Two delivery mechanisms, configured independently under `[activity]`: a **hook command** (simplest: run a local script) and an **MQTT publisher** (decoupled: any number of services subscribe). Both are off until configured; with neither set, nothing leaves the process and there is zero overhead.

## The signals

| Event           | Fires when                               | Notes                                                           |
| --------------- | ---------------------------------------- | --------------------------------------------------------------- |
| `activity.busy` | the agent goes from idle to working      | only on the 0→1 edge, _not_ for every turn                      |
| `activity.idle` | the agent goes from working back to idle | only on the 1→0 edge, when the **last** in-flight turn finishes |
| `turn.start`    | every turn begins                        | carries `flow`, `model`, `contact`, `trigger`, ids              |
| `turn.end`      | every turn ends                          | the above plus `outcome` and `durationMs`                       |

"Working" means **actively processing a turn right now**, not "has pending work". A program that has scheduled its next run for ten minutes' time is **idle** in between.

Only conversation turns are counted today: chat-socket turns, and turns that come off the trigger queue (events). **Program runs (including daydreams) don't emit signals yet**, so the LEDs stay steady while a program is running.

If a second message arrives while the agent is already working, you get a `turn.start` (for the new turn) but **not** another `activity.busy`. The busy edge only fires when going from fully idle to working. So for the LED case: `activity.busy` starts the animation, `activity.idle` stops it, and concurrent turns in between don't disturb it.

### Signal payload

Every signal is a small JSON object:

```json
{
  "event": "turn.start",
  "ts": "2026-06-13T10:00:00.000Z",
  "inFlight": 1,
  "turn": {
    "flow": "conversation",
    "model": "chat",
    "contact": null,
    "trigger": "human",
    "conversationId": "…",
    "turnId": "…"
  }
}
```

`activity.busy` / `activity.idle` carry just `event`, `ts`, and `inFlight` (no `turn`). `turn.end` adds `outcome` and `durationMs` inside `turn`. `contact` is a **display name or `null`**. It's `null` for every chat-socket turn (the CLI, a TUI or a web client), and a name only for a trigger-queue turn from a known contact. Sycamore never puts phone numbers or email addresses in a signal.

> **This is the shape the _hook_ receives** (the full envelope on stdin). The **MQTT** topics carry _reshaped, per-topic_ payloads: the `state` topic is `{state, since}` and the `turn/*` topics carry only the inner `turn` object, with no `event`/`ts`/`inFlight` wrapper. If you're writing an MQTT subscriber, use the exact schemas in [Consuming the signals](#consuming-the-signals-writing-a-subscriber) below, not this envelope.

## Hook command (start here)

The simplest consumer: point `[activity].hook` at an executable. Sycamore runs it **once per signal**, fire-and-forget, with the event name as `$1` and the full signal JSON on stdin.

```toml
[activity]
hook = "/home/zee/bin/sycamore-activity.sh"
hook_timeout_ms = 5000   # kill the script if it runs longer than this (default 5000)
```

A minimal LED script:

```sh
#!/bin/sh
case "$1" in
  activity.busy) systemctl --user start sycamore-leds-animate.service ;;
  activity.idle) systemctl --user stop  sycamore-leds-animate.service ;;
esac
```

Make it executable (`chmod +x`), point the config at it, restart the daemon, and you're done. A fuller starter (including how to parse the JSON payload with `jq` and an MQTT alternative) ships at `templates/sycamore-activity.sample.sh`.

Things to know:

- **It runs for every signal**, including the per-turn ones. Switch on `$1` and ignore the events you don't care about. At human chat rates this is a handful of invocations per minute, fine for a Pi.
- **It's fire-and-forget with a timeout.** A slow or hung script can't stall a turn or pile up processes; it's killed after `hook_timeout_ms` and the kill is logged.
- **No shell is involved.** The command is executed directly, so there's no shell-injection surface and no argument splitting. If you need arguments, put them inside your script.
- **Failures are logged, never fatal.** A missing script, a non-zero exit, or a timeout produces a `warn` log line and nothing more. The agent keeps working.
- **The payload is an outbound data flow.** Whatever your script does with the contact name, model, etc. is your call. Sycamore just hands it over.

## MQTT publisher

If you'd rather have several services react independently (or react from another machine), publish to an MQTT broker instead of (or as well as) the hook. Stand up a broker on the host (e.g. Mosquitto) and point Sycamore at it:

```toml
[activity.mqtt]
broker_url = "mqtt://127.0.0.1:1883"
username = ""            # optional
password = ""            # optional
topic_prefix = "sycamore/zee"
qos = 0                  # 0, 1, or 2
```

**Give each agent its own `topic_prefix`.** The default is plain `sycamore`, so two agents on one host (or any two pointed at the same broker) would publish to the same topics. Their retained `state` messages would overwrite each other and a subscriber couldn't tell them apart. Use something like `sycamore/<agent>`, as above.

Topics published under the prefix:

| Topic                 | Retained? | Payload                                   |
| --------------------- | --------- | ----------------------------------------- |
| `<prefix>/state`      | **yes**   | `{"state":"busy"\|"idle","since":"<ts>"}` |
| `<prefix>/turn/start` | no        | `{flow, model, contact, trigger, …}`      |
| `<prefix>/turn/end`   | no        | `{… outcome, durationMs}`                 |

The `state` topic is **retained**, which is the reason to prefer MQTT for the coarse busy/idle state: a subscriber connecting at any time immediately receives the current state. So if your LED daemon restarts, it re-syncs instantly instead of waiting for the next transition. Quick check from the command line:

```sh
mosquitto_sub -t 'sycamore/zee/state' -v
# sycamore/zee/state {"state":"idle","since":"2026-06-13T10:00:00.000Z"}
```

Resilience: if the broker is down at startup (or goes away later), Sycamore reconnects in the background and drops publishes in the meantime with a single debounced warning. It never blocks a turn or crashes. Broker credentials live in `sycamore.toml`, which is mode 0600.

Credentials and the broker connection are the only setup; the broker can be local-only (bound to `127.0.0.1`) if you just want on-host subscribers.

### Consuming the signals (writing a subscriber)

Everything a subscriber needs to react, e.g. a daemon driving a front-panel display and LED animations. Each topic carries a **flat JSON object** (no envelope); the schemas differ per topic.

**`<prefix>/state`**: retained.

| Field   | Type                  | Notes                  |
| ------- | --------------------- | ---------------------- |
| `state` | `"busy"` \| `"idle"`  | current activity state |
| `since` | string (ISO-8601 UTC) | when this state began  |

**`<prefix>/turn/start`** and **`<prefix>/turn/end`**: not retained. Both carry the `turn` object. `turn/end` adds the last two fields.

| Field            | Type                         | Present when                                                                                                                                                                                                   |
| ---------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flow`           | `"conversation"` \| `"task"` | always. Only `"conversation"` is emitted today _(`"task"` belonged to the retired task runner; `"handler"` / `"dream"` are reserved)_                                                                          |
| `model`          | string                       | always, the model alias handling the turn                                                                                                                                                                      |
| `contact`        | string \| `null`             | always. `null` for every chat-socket turn; a display name only for a trigger-queue turn from a known contact                                                                                                   |
| `trigger`        | string                       | always, what caused the turn. Fixed at `"human"` for a chat-socket turn. For a turn off the trigger queue it's the raw trigger-queue kind (e.g. `"event"`), so treat this as an open string, not a closed set. |
| `conversationId` | string                       | conversation turns (absent for tasks)                                                                                                                                                                          |
| `taskId`         | string                       | task turns only, so not emitted today                                                                                                                                                                          |
| `turnId`         | string                       | the turn / iteration id                                                                                                                                                                                        |
| `outcome`        | `"completed"` \| `"error"`   | **`turn/end` only**                                                                                                                                                                                            |
| `durationMs`     | number                       | **`turn/end` only**                                                                                                                                                                                            |

**Ordering** (useful for syncing the FPD and LEDs):

- idle → working: `state` = `busy` is published **first**, then `turn/start`.
- working → idle: `turn/end` is published **first**, then `state` = `idle`.
- a turn starting/ending while others are still running produces a `turn/start`/`turn/end` with **no** `state` change.

So drive the coarse LED animation off the **`state`** topic, and use `turn/*` for richer FPD content (who/what/how long). Because `state` is retained, your daemon receives the current state immediately on subscribe. No need to wait for the next transition, and it re-syncs cleanly across daemon restarts.

A minimal Node subscriber (uses the `mqtt` package, `npm i mqtt`):

```js
import mqtt from "mqtt";

const PREFIX = "sycamore/zee"; // must match [activity.mqtt].topic_prefix
const client = mqtt.connect("mqtt://127.0.0.1:1883");

client.on("connect", () => client.subscribe(`${PREFIX}/#`));

client.on("message", (topic, buf) => {
  const data = JSON.parse(buf.toString());
  switch (topic) {
    case `${PREFIX}/state`: // { state, since } — retained
      if (data.state === "busy") startLedAnimation();
      else steadyLeds();
      updateFpd(data.state);
      break;
    case `${PREFIX}/turn/start`: // { flow, model, contact, trigger, ... }
      updateFpd(`${data.contact ?? "—"} · ${data.model}`);
      break;
    case `${PREFIX}/turn/end`: // { ..., outcome, durationMs }
      break;
  }
});
```

Subscriber-side QoS is your choice and independent of the publisher's `qos`. QoS 0 is fine for LEDs since the retained `state` message recovers the current state on (re)connect.

## Troubleshooting

- **Nothing happens.** Check the daemon logs at startup for `activity: hook consumer attached` and/or `activity: mqtt publisher attached`. If neither appears, the config keys are missing or misspelled: `hook` (a path) and `[activity.mqtt].broker_url` (a URL) are what switch each consumer on.
- **Hook never runs.** Look for `activity hook: failed to run` (bad path / not executable) or `activity hook: non-zero exit` in the logs. Confirm the file is `chmod +x` and runs standalone: `echo '{}' | /home/zee/bin/sycamore-activity.sh activity.busy`.
- **LEDs stuck on.** The busy/idle edges are driven by an in-flight counter that decrements in a `finally`, so a crashed turn can't strand it. If you see "stuck busy", it's almost certainly the LED script's own state, not Sycamore's. The `<prefix>/state` retained MQTT message (or a `turn.end`/`activity.idle` log line) tells you Sycamore's actual state.
- **MQTT not connecting.** Look for `mqtt: connected` vs `mqtt: offline` / `mqtt: client error` in the logs, and confirm `broker_url`, credentials, and that the broker is reachable from the host.

## Config reference

| Key                                      | Default              | Meaning                                   |
| ---------------------------------------- | -------------------- | ----------------------------------------- |
| `[activity].hook`                        | _(unset → disabled)_ | path to an executable run on every signal |
| `[activity].hook_timeout_ms`             | `5000`               | kill the hook if it runs longer than this |
| `[activity.mqtt].broker_url`             | _(unset → disabled)_ | e.g. `mqtt://127.0.0.1:1883`              |
| `[activity.mqtt].username` / `.password` | _(unset)_            | broker credentials, if required           |
| `[activity.mqtt].topic_prefix`           | `sycamore`           | prefix for all published topics           |
| `[activity.mqtt].qos`                    | `0`                  | publish QoS (0, 1, or 2)                  |
