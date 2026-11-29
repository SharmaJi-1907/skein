#include "motor.h"

namespace {
int last_value = 0;
}

extern "C" int sensor_read(void) { return last_value; }
