class A {
    int F(int[] items, int limit) {
        int total = 0;
        foreach (var it in items) {
            if (it < 0) continue;
            else if (it > limit) break;
            total += it;
        }
        try {
            Save(total);
        } catch (Exception err) {
            Log(err);
        }
        switch (total) {
            case 0:
                return -1;
            default:
                total = 2;
                break;
        }
        return total;
    }
}
