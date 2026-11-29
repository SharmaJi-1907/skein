#include <functional>
#include <memory>

#include "geometry.hpp"
#include "util.h"

namespace app {

class Reporter {
 public:
  void report(const geo::Shape& s);
  void run(geo::Circle& c);

 private:
  void emit(double v);
  int count_ = 0;
};

void Reporter::report(const geo::Shape& s) {
  emit(s.area());
  this->emit(SQUARE(2.0));
}

void Reporter::emit(double v) {
  log_value("report", v);
  count_++;
}

void Reporter::run(geo::Circle& c) {
  auto doubled = c + c;
  report(doubled);
  std::function<void(double)> cb = [this](double v) { emit(v); };
  cb(1.0);
}

}  // namespace app

static void on_tick(int n) { log_value("tick", n); }

static void every(int n, void (*fn)(int)) {
  for (int i = 0; i < n; ++i) fn(i);
}

int main() {
  geo::Circle c(2.0);
  app::Reporter r;
  r.run(c);
  every(3, on_tick);
  every(4,
        &on_tick);
  auto shape = std::make_unique<geo::Circle>(1.0);
  shape->area();
  geo::Point a{0, 0};
  return geo::distance(a, a) > 0 ? 0 : 1;
}
