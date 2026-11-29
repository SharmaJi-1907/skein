const std = @import("std");
const vec = @import("vec.zig");
const Vec = @import("vec.zig").Vec;
const opts = @import("build_options");
const clap = @import("clap");

extern "c" fn puts(s: [*:0]const u8) c_int;

fn helper(n: i32) i32 {
    return n + 1;
}

fn apply(f: *const fn (i32) i32, n: i32) i32 {
    return f(n);
}

pub fn main() !void {
    var a = Vec.init(1, 2);
    const b: Vec = Vec.init(3, 4);
    a.add(b);
    _ = vec.dot(a, b);
    _ = apply(helper, 2);
    _ = puts("hi");
    std.debug.print("{d}\n", .{helper(1)});
    _ = opts.version;
    _ = clap.parse();
}

test "vec adds" {
    var a = Vec.init(1, 1);
    a.add(Vec.init(1, 1));
    try std.testing.expect(helper(1) == 2);
}
