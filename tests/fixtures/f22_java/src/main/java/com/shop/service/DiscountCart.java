package com.shop.service;

import com.shop.util.Money;

public class DiscountCart extends Cart {
  @Override
  public int total() { return Money.add(super.total(), -10); }

  public void addAll(java.util.List<com.shop.model.Item> list) { list.forEach(this::add); }
}
