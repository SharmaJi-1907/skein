#include "driver/gpio.h"

void blink(void) {
    gpio_set_level(2, 1);
}
