export async function load() {
  await fetch("/version");
  await fetch("/api/items");
  await fetch("/admin/items/3", { method: "DELETE" });
  await fetch("/user", { method: "POST" });
  await fetch("/token");
  await fetch("/auth");
}
