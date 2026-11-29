#include "robot.h"
#include "hal_timer.h"

int16_t pwm_write(int16_t duty) {
    hal_timer_set(duty);
    return duty;
}
