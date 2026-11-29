use axum::{routing::get, Router};

async fn list_tags() -> String { String::new() }

fn app() -> Router {
    Router::new().route("/tags", get(list_tags))
}
