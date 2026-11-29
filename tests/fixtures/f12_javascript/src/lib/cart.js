export class Cart {
  constructor() {
    this.items = [];
  }
  add(item) {
    this.items.push(item);
    this.touch();
  }
  touch() {
    this.updated = Date.now();
  }
  total() {
    return this.items.reduce((s, i) => s + i.price, 0);
  }
}

export class DiscountCart extends Cart {
  total() {
    return super.total() * 0.9;
  }
  addAll(items) {
    items.forEach((i) => this.add(i));
  }
}
