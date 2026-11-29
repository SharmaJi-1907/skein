import knex from "knex";

const db = knex({ client: "pg" });

export async function recent() {
  return db("orders").limit(10);
}

export async function legacy(pool: any) {
  return pool.query("INSERT INTO audit_log (msg) VALUES ($1)", ["x"]); // no definition in the project
}
