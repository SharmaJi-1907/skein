import mqtt from "mqtt";

const c = mqtt.connect("ws://localhost:9001");

export function follow() {
  c.subscribe("robot/+");
  c.subscribe("Robot/State"); // near miss: topics are case-sensitive
}
