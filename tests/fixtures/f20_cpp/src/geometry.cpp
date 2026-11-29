#include "geometry.hpp"

#include <cmath>

namespace geo {

double distance(const Point& a, const Point& b) {
  return std::sqrt((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y));
}

std::string Shape::describe() const { return "area " + std::to_string(area()); }

Circle::Circle(double r) : r_(r) {}

double Circle::area() const { return 3.14159 * r_ * r_; }

Circle Circle::operator+(const Circle& o) const { return Circle(r_ + o.r_); }

double total_area(const std::vector<Shape*>& shapes) {
  double sum = 0;
  for (Shape* s : shapes) sum += s->area();
  return sum;
}

}  // namespace geo
