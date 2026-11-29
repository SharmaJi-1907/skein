#pragma once
#include <string>
#include <vector>

namespace geo {

struct Point {
  double x;
  double y;
};

double distance(const Point& a, const Point& b);

class Shape {
 public:
  virtual ~Shape() {}
  virtual double area() const = 0;
  std::string describe() const;
};

class Circle : public Shape {
 public:
  explicit Circle(double r);
  double area() const override;
  Circle operator+(const Circle& o) const;

 private:
  double r_;
};

double total_area(const std::vector<Shape*>& shapes);

}  // namespace geo
