package org.demo.common;

import org.demo.vehicle.Vehicle;

public abstract class ControlsFragment {
  protected Vehicle vehicle;

  protected int mode() {
    return vehicle.getDriveMode();
  }
}
