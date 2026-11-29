package trip;

import java.lang.reflect.Method;
import trip.a.*;
import trip.b.*;

public class Tripwire {
  interface Shape {
    double area();
  }

  static class Sq implements Shape {
    public double area() { return 1; }
  }

  static Shape make() { return new Sq(); }

  void go(Shape s, Object o, Runnable cb) throws Exception {
    s.area();
    var v = make();
    v.area();
    make().area();
    Method m = o.getClass().getMethod("area");
    m.invoke(o);
    cb.run();
    Helper.help();
    over(1);
    over("x");
    Runnable r = () -> {};
    r.run();
  }

  void over(int x) {}

  void over(String x) {}

  void shadow(java.util.function.Supplier<String> make) { make.get(); }
}
