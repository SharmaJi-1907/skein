package org.demo.robot;

import org.demo.common.CameraFragment;
import org.demo.vehicle.Sonar;

public class FreeRoamFragment extends CameraFragment {
  public void toggle() {
    int m = vehicle.getDriveMode();
  }

  public void shadowed(Sonar vehicle) {
    int m = vehicle.getDriveMode();
  }

  public void unknownField() {
    int m = gamepad.getDriveMode();
  }
}
