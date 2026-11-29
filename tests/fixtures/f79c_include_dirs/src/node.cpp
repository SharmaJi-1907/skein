#include "robot_node/sensors/battery_state.hpp"
#include "util/clamp.h"

void BatteryState::publish() {
  clamp(1, 0, 2);
}
