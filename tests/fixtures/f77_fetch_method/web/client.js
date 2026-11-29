export async function save(item) {
  const url = "/api/items";
  return fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(item) });
}

export async function load() {
  return fetch("/api/items");
}

export async function loadWithOptions() {
  return fetch("/api/items", { headers: { Accept: "application/json" } });
}
