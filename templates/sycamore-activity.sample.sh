#!/bin/sh
# Sample Sycamore activity hook (M39).
#
# Copy somewhere on the agent host, make it executable (chmod +x), and
# point at it from ~/.sycamore/sycamore.toml:
#
#   [activity]
#   hook = "/home/zee/bin/sycamore-activity.sh"
#
# Sycamore runs this once per signal, fire-and-forget with a timeout:
#   $1     the event name
#   stdin  the full ActivitySignal as JSON
#
# Keep it fast and non-blocking. Events:
#   activity.busy   idle -> working (only on the 0->1 edge)
#   activity.idle   working -> idle (only on the 1->0 edge)
#   turn.start      every turn begins   (JSON: flow, model, contact, trigger, ids)
#   turn.end        every turn ends     (JSON: ... outcome, durationMs)

event="$1"
payload="$(cat)"   # available if you want to parse it, e.g. with `jq`

case "$event" in
  activity.busy)
    # Sycamore started working — kick off the LED animation.
    # e.g. systemctl --user start sycamore-leds-animate.service
    ;;
  activity.idle)
    # Back to idle — return the LEDs to a steady state.
    # e.g. systemctl --user stop sycamore-leds-animate.service
    ;;
  turn.start | turn.end)
    # Per-turn detail (who/what). Optional — not needed for the basic
    # busy/idle LED effect. Example: log the contact + model.
    #   echo "$payload" | jq -r '.turn | "\(.flow) \(.model) \(.contact // "-")"'
    :
    ;;
esac

# --- MQTT alternative -------------------------------------------------
# If you'd rather consume signals over MQTT (so multiple services can
# subscribe), set [activity.mqtt] in sycamore.toml instead of (or as well
# as) this hook, then subscribe to the retained state topic — a late
# subscriber re-syncs to the current state immediately:
#
#   mosquitto_sub -t 'sycamore/zee/state' -v
#   # {"state":"busy","since":"2026-06-13T10:00:00.000Z"}
