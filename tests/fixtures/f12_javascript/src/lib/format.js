export function formatPrice(n) {
  return "$" + round(n);
}

function round(n) {
  return Math.round(n * 100) / 100;
}
