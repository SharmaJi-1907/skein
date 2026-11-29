#include "motor.h"

static int clamp_speed(int s) { return s > 255 ? 255 : s; }

void motor_init(int pin) { motor_set_speed(pin, 0); }

void motor_set_speed(int pin, int speed) {
  int v = clamp_speed(speed);
  (void)pin;
  (void)v;
}

int firmware_poll(void) { return sensor_read(); }
