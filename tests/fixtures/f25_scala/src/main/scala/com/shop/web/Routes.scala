package com.shop.web

import com.shop.service.{Audit, Cart => ShopCart}
import javax.ws.rs.{GET, Path}

@Path("/cart")
class Routes {
  private val cart: ShopCart = new ShopCart(new Audit)

  @GET
  @Path("/total")
  def total(): Int = cart.checkout()
}

object Main {
  def main(args: Array[String]): Unit = {
    val routes = new Routes()
    routes.total()
  }
}
