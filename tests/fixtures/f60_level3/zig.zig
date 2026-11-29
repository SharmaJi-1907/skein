fn f(items: []const i32, limit: i32) i32 {
    var total: i32 = 0;
    for (items) |it| {
        if (it < 0) continue else if (it > limit) break;
        total += it;
    }
    switch (total) {
        0 => return -1,
        else => total = 2,
    }
    return total;
}
