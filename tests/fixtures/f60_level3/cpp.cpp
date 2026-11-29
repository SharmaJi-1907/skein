int f(int n) {
    int total = 0;
    for (int i = 0; i < n; i++) {
        if (i == 2) continue;
        total += i;
    }
    try {
        save(total);
    } catch (const std::exception& err) {
        log(err);
    }
    return total;
}
