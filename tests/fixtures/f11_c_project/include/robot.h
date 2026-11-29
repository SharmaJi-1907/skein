#ifndef ROBOT_H
#define ROBOT_H
#include <stdint.h>

#define MAX_SPEED 100
#define CLAMP(v, lo, hi) ((v) < (lo) ? (lo) : ((v) > (hi) ? (hi) : (v)))

typedef struct {
    int16_t speed;
    void (*on_update)(int16_t);
} robot_t;

extern int g_tick;

void robot_init(robot_t *r);
void robot_set_speed(robot_t *r, int16_t v);
int16_t pwm_write(int16_t duty);
#endif
