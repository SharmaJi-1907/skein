use crate::Shape;

pub struct Circle {
    pub r: f64,
}

impl Circle {
    pub fn new(r: f64) -> Self {
        Self { r }
    }

    pub fn diameter(&self) -> f64 {
        self.r * 2.0
    }

    fn check(&self) -> bool {
        self.diameter() > 0.0
    }
}

impl Shape for Circle {
    fn area(&self) -> f64 {
        self.check();
        3.14 * self.r * self.r
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_works() {
        let c = Circle::new(1.0);
        assert!(c.diameter() > 0.0);
    }
}
