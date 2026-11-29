import { formatPrice } from "../lib/index.js";

export function Price({ amount }) {
  return <span>{formatPrice(amount)}</span>;
}

export function Basket({ items }) {
  return <ul>{items.map((i) => <Price amount={i.price} />)}</ul>;
}
