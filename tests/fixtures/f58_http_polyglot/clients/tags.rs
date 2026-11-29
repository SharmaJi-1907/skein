async fn tags() {
    let client = reqwest::Client::new();
    client.get("http://app/tags").send().await;
}
