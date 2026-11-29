pub mod geo;
mod util;

pub use geo::Circle;

pub trait Shape {
    fn area(&self) -> f64;
    fn describe(&self) -> String {
        format!("area {}", self.area())
    }
}

pub fn total(shapes: &[Box<dyn Shape>]) -> f64 {
    util::sum(shapes.iter().map(|s| s.area()))
}

#[macro_export]
macro_rules! square {
    ($x:expr) => {
        $x * $x
    };
}
