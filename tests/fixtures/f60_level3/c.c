int f(int n, int limit) {
    int total = 0;
    for (int i = 0; i < n; i++) {
        if (i == 2) continue;
        if (i > limit) break;
        total += i;
    }
    switch (total) {
    case 0:
        return -1;
    case 1:
    case 2:
        total = 3;
        break;
    default:
        total = 4;
    }
    {
        int total = 9;
        use(total);
    }
    return total;
}
