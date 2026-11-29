fun labeled(xs: List<List<Int>>): Int {
    var n = 0
    outer@ for (row in xs) {
        for (v in row) {
            if (v < 0) continue@outer
            n++
        }
        n--
    }
    return n
}
