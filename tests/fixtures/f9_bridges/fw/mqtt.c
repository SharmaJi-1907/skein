#include "mqtt_client.h"

void report(int temp) {
    esp_mqtt_client_publish(client, "sensors/temp", "25", 0, 1, 0);
}
