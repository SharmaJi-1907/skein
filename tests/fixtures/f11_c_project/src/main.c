#include <stdlib.h>
#include "robot.h"

static robot_t bot;

int main(int argc, char **argv) {
    void (*step)(robot_t *, int16_t) = robot_set_speed;
    robot_init(&bot);
    step(&bot, atoi(argv[1]));
    robot_set_speed(&bot, MAX_SPEED);
    return g_tick;
}
