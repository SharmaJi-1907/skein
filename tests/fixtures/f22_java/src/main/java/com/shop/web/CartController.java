package com.shop.web;

import com.shop.model.Item;
import com.shop.service.Cart;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CartController {
  private final Cart cart = new Cart();

  @GetMapping("/cart/total")
  public int total() { return cart.total(); }

  @PostMapping(value = "/cart/{name}")
  public void add(@PathVariable("name") String name) {
    cart.add(new Item(name, 100));
    Runnable r = new Runnable() {
      public void run() { log(name); }
    };
    r.run();
  }

  private void log(String s) {}

  public static void main(String[] args) { new CartController().total(); }
}
