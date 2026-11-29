#include <chrono>
#include <functional>
#include <memory>

#include "motor.h"
#include "rclcpp/rclcpp.hpp"
#include "std_msgs/msg/int32.hpp"

class MotorNode : public rclcpp::Node {
 public:
  MotorNode() : Node("motor_node") {
    motor_init(3);
    pub_ = this->create_publisher<std_msgs::msg::Int32>("motor/speed", 10);
    sub_ = this->create_subscription<std_msgs::msg::Int32>(
        "motor/cmd", 10, std::bind(&MotorNode::on_cmd, this, std::placeholders::_1));
    timer_ = this->create_wall_timer(std::chrono::milliseconds(100), [this]() { publish_reading(); });
  }

 private:
  void on_cmd(const std_msgs::msg::Int32::SharedPtr msg) { motor_set_speed(3, msg->data); }

  void publish_reading() {
    auto m = std_msgs::msg::Int32();
    m.data = sensor_read();
    pub_->publish(m);
  }

  rclcpp::Publisher<std_msgs::msg::Int32>::SharedPtr pub_;
  rclcpp::Subscription<std_msgs::msg::Int32>::SharedPtr sub_;
  rclcpp::TimerBase::SharedPtr timer_;
};

int main(int argc, char** argv) {
  rclcpp::init(argc, argv);
  rclcpp::spin(std::make_shared<MotorNode>());
  rclcpp::shutdown();
  return 0;
}
