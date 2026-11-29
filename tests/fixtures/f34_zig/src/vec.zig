const std = @import("std");

pub const Vec = struct {
    x: i32,
    y: i32,

    const Self = @This();

    pub fn init(x: i32, y: i32) Vec {
        return .{ .x = x, .y = y };
    }

    pub fn add(self: *Self, o: Vec) void {
        self.x += o.x;
        self.normalize();
    }

    fn normalize(self: *Self) void {
        _ = self;
    }
};

pub fn dot(a: Vec, b: Vec) i32 {
    return a.x * b.x + a.y * b.y;
}

pub const Counter = struct {
    n: u32,

    pub fn bump(c: *@This()) void {
        c.reset();
    }

    fn reset(c: *@This()) void {
        c.n = 0;
    }
};
