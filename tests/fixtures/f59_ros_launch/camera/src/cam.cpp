#include "rclcpp/rclcpp.hpp"

class Cam : public rclcpp::Node {
 public:
  Cam() : Node("cam") {
    pub_ = this->create_publisher<std_msgs::msg::String>("/camera/image_raw", 10);
  }
};
