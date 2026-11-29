package com.shop.util;

public final class Money {
  private Money() {}

  public static String format(int cents) { return cents / 100 + "." + cents % 100; }

  public static int add(int a, int b) { return a + b; }

  public static int add(int a, int b, int c) { return add(add(a, b), c); }
}
