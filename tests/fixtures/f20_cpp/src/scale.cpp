#include "geometry.hpp"
#include "util.h"

using namespace geo;

static double scale(double v, double k) { return v * k; }
static double scale(double v) { return scale(v, 2.0); }

template <typename T>
T clamp_value(T v, T lo, T hi) { return v < lo ? lo : (v > hi ? hi : v); }

double scaled_distance(const Point& a, const Point& b) {
  double d = distance(a, b);
  log_value("distance", d);
  return clamp_value(scale(d), 0.0, 100.0);
}
