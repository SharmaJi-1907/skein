class A {
  int f(int[] items, int limit) {
    int total = 0;
    for (int it : items) {
      if (it < 0) continue;
      else if (it > limit) break;
      total += it;
    }
    try {
      save(total);
    } catch (Exception err) {
      log(err);
    }
    Runnable r = () -> use(total);
    return total;
  }
}
