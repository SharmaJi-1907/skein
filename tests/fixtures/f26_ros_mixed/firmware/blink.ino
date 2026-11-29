#include "motor.h"

const int LED = 13;

void setup() {
  pinMode(LED, OUTPUT);
  motor_init(5);
}

void loop() {
  digitalWrite(LED, HIGH);
  delay(500);
  motor_set_speed(5, sensor_read());
}
