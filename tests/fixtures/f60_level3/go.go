package m

func f(items []int, limit int) int {
	total := 0
	for _, it := range items {
		if it < 0 {
			continue
		} else if it > limit {
			break
		}
		total += it
	}
	switch total {
	case 0:
		return -1
	default:
		total = 2
	}
	g := func(x int) int { return x + total }
	return g(total)
}
