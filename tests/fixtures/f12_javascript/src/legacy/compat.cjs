// CommonJS: require bindings, destructuring, module.exports object.
const path = require("path");
const { applyDiscount } = require("../lib/pricing.js");
const helpers = require("./helpers.cjs");

function legacyTotal(items) {
  return helpers.sum(items.map(helpers.price));
}

function describe(items) {
  return path.join("totals", applyDiscount(legacyTotal(items), 5).toString());
}

module.exports = { legacyTotal, describe };
