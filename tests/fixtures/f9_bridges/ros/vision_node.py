import rospy
from std_msgs.msg import String

pub = rospy.Publisher("/camera/detections", String, queue_size=1)


def tick():
    pub.publish("x")
