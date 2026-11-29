package t

func sw(k int) int {
	r := 0
	for k > 0 {
		switch k {
		case 2:
			r++
			break
		default:
			r--
		}
		k--
	}
	return r
}

func shadow(x int) int {
	y := x
	if x := y + 1; x > 2 {
		y = x
	}
	return y
}

func noCond(k int) int {
	acc := 0
	switch {
	case k > 3:
		acc = 1
	}
	return acc
}

func ft(k int) int {
	r := 0
	switch k {
	case 1:
		r = 1
		fallthrough
	case 2:
		r += 2
	}
	return r
}
