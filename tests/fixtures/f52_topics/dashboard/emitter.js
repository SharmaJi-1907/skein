export function relay(em) {
  em.publish("robot/cmd"); // near miss: no MQTT import here
}
