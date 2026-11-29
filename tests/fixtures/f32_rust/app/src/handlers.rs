use super::config::Settings;
use shapes::Shape;

pub async fn health() -> &'static str {
    "ok"
}

pub fn run(s: &dyn Shape) {
    s.area();
    s.describe();
    let _st = Settings::default();
}
