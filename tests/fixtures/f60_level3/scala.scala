object M {
  def f(items: List[Int], limit: Int): Int = {
    var total = 0
    for (it <- items) {
      if (it < 0) total += 1 else total += it
    }
    total match {
      case 0 => return -1
      case _ => total = 2
    }
    total
  }
}
