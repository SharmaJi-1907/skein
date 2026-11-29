mod config;
mod handlers;

use axum::{routing::get, Router};
use shapes::{Circle, Shape};

#[tokio::main]
async fn main() {
    let c = Circle::new(2.0);
    let d: Circle = Circle::new(1.0);
    d.diameter();
    c.area();
    shapes::total(&[]);
    let _n = shapes::square!(3.0);
    config::load();
    let _app = Router::new().route("/health", get(handlers::health));
    handlers::run(&d);
}
