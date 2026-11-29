package com.shop.service;

import static com.shop.util.Money.format;

import com.shop.model.*;
import java.util.ArrayList;
import java.util.List;

public class Cart implements Priced {
  private final List<Item> items = new ArrayList<>();
  private final Audit audit = new Audit();

  public void add(Item item) {
    items.add(item);
    audit.record("add " + item.getName());
    touch();
  }

  private void touch() {}

  @Override
  public int total() {
    int sum = 0;
    for (Item i : items) sum += i.getPrice();
    return sum;
  }

  public String describe() { return format(total()); }
}
