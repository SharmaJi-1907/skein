#include "mqtt_client.h"

#define TOPIC_CMD "robot/cmd"

void on_connected(void *client) {
    esp_mqtt_client_subscribe(client, TOPIC_CMD, 0);
}

void report_state(void *client) {
    esp_mqtt_client_publish(client, "robot/state", "on", 0, 1, 0);
}
