#ifndef MOTOR_H
#define MOTOR_H

#ifdef __cplusplus
extern "C" {
#endif

void motor_init(int pin);
void motor_set_speed(int pin, int speed);
int sensor_read(void);

#ifdef __cplusplus
}
#endif

#endif
