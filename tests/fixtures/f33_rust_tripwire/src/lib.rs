use std::any::Any;

pub trait Op {
    fn run(&self);
}

pub struct A;

impl Op for A {
    fn run(&self) {}
}

pub struct Holder {
    pub cb: Box<dyn Fn()>,
}

fn helper() {}

fn make() -> fn() {
    helper
}

pub fn dispatch(o: &dyn Op, g: impl Op, h: Holder, table: Vec<fn()>) {
    o.run(); // trait object: at most probable
    g.run(); // impl Trait: at most probable
    (h.cb)(); // closure stored in a field
    table[0](); // function value in a container
    let helper = || {}; // a local shadowing the module function
    helper();
    let f = make();
    f(); // a function value in a local
    make()(); // call on a call result
}

pub fn generic<T: Op>(t: T) {
    t.run(); // the callee depends on the type argument
}

pub fn reflect(x: &dyn Any) {
    x.downcast_ref::<A>(); // dynamic typing through std::any
}
