fun f(items: List<Int>, limit: Int): Int {
    var total = 0
    for (it in items) {
        if (it < 0) {
            continue
        }
        total += it
    }
    when (total) {
        0 -> return -1
        else -> total = 2
    }
    return total
}
