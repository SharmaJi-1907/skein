fn f(items: &[i32], limit: i32) -> i32 {
    let mut total = 0;
    for it in items {
        if *it < 0 {
            continue;
        } else if *it > limit {
            break;
        }
        total += it;
    }
    match total {
        0 => return -1,
        _ => total = 2,
    }
    let g = |x: i32| x + total;
    g(total)
}
