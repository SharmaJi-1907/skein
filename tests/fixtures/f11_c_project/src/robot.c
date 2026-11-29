#include <stdio.h>
#include "robot.h"

int g_tick = 0;
static int s_count = 0;

static void log_speed(int16_t v) {
    printf("speed %d\n", v);
    s_count++;
}

void robot_init(robot_t *r) {
    r->speed = 0;
    r->on_update = log_speed;
    g_tick = 0;
}

void robot_set_speed(robot_t *r, int16_t v) {
    r->speed = CLAMP(v, -MAX_SPEED, MAX_SPEED);
    pwm_write(r->speed);
    r->on_update(r->speed);
#ifdef DEBUG
    log_speed(r->speed);
#endif
    g_tick++;
}
