const Op = struct {
    run: *const fn () void, // a function pointer stored in a field
};

fn helper() void {}

fn getF() *const fn () void {
    return helper;
}

fn generic(comptime T: type, v: T) void {
    v.run(); // the callee depends on the type argument
}

fn dispatch(op: Op, table: []const *const fn () void, i: usize) void {
    op.run(); // field holding a function pointer
    table[i](); // function value in a container
    const alias = helper;
    alias(); // a function value in a local
    @field(op, "run")(); // reflection-like builtin
    getF()(); // call on a call result
}

fn shadow(helper: *const fn () void) void {
    helper(); // the parameter shadows the module function
}

const P = struct {
    const Self = @This();

    fn a(self: Self, other: Self) void {
        _ = self;
        other.b(); // not the receiver: only probable
    }

    fn b(self: Self) void {
        _ = self;
    }
};
