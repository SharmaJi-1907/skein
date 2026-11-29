#include <rclc/rclc.h>

static rcl_publisher_t battery_pub;

void init_battery(rcl_node_t *node) {
    rclc_publisher_init_best_effort(
        &battery_pub,
        node,
        ROSIDL_GET_MSG_TYPE_SUPPORT(sensor_msgs, msg, BatteryState),
        "battery"
    );
}
