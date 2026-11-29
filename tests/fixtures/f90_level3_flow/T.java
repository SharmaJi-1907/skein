class T {
  int labeled(int[][] m) {
    int n = 0;
    outer:
    for (int[] row : m) {
      for (int v : row) {
        if (v < 0) continue outer;
        if (v > 9) break outer;
        n += v;
      }
      n++;
    }
    return n;
  }
  int arrow(int k) {
    int r = 0;
    switch (k) {
      case 1 -> r = 10;
      case 2 -> r = 20;
      default -> r = 30;
    }
    return r;
  }
}
