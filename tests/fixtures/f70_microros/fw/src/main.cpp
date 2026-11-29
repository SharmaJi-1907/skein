#include <micro_ros_arduino.h>
#include <rclc/rclc.h>

#define TOPIC_PREFIX

rcl_node_t node;
rcl_publisher_t odom_pub;
rcl_publisher_t imu_pub;
rcl_subscription_t twist_sub;

void setup_ros() {
    rclc_subscription_init_default(
        &twist_sub,
        &node,
        ROSIDL_GET_MSG_TYPE_SUPPORT(geometry_msgs, msg, Twist),
        "cmd_vel"
    );
    rclc_publisher_init_default(&odom_pub, &node, ROSIDL_GET_MSG_TYPE_SUPPORT(nav_msgs, msg, Odometry), "odom/unfiltered");
    rclc_publisher_init_default(
        &imu_pub,
        &node,
        ROSIDL_GET_MSG_TYPE_SUPPORT(sensor_msgs, msg, Imu),
        TOPIC_PREFIX "imu/data"
    );
}
