import axios from "axios";

export async function show(id: string) {
  await fetch("/api/users/7");
  await fetch("/status");
  await axios.get("/accounts/3");
  await axios.post("/accounts");
  await fetch(`/api/users/${id}`);
  const m = new Map<string, number>();
  m.get("/status");
}
