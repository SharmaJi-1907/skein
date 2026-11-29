// ESM entry: default, named and namespace imports, a node_modules wall, a node: builtin, callbacks by name.
import express from "express";
import { readFileSync } from "node:fs";
import * as pricing from "./lib/pricing.js";
import { formatPrice, Cart } from "./lib/index.js";
import logger from "./lib/logger.js";
import { legacyTotal } from "./legacy/compat.cjs";

const app = express();

function listItems(req, res) {
  const cart = new Cart();
  cart.add({ price: 3 });
  res.send(formatPrice(pricing.applyDiscount(cart.total(), 10)));
}

function health(req, res) {
  logger("health");
  res.json({ ok: true });
}

app.get("/api/items", listItems);
app.get("/health", health);

export function start(port) {
  const config = JSON.parse(readFileSync("config.json", "utf8"));
  app.listen(port, () => logger(`listening on ${port}`));
  legacyTotal([]);
  return config;
}

start(3000);
