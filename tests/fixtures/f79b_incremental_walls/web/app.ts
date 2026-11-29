import React from "react";
import { today } from "./date";

export function render() {
  return React.createElement("p", null, today());
}
