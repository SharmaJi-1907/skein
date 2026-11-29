pub fn labeled(m: &[Vec<i32>]) -> i32 {
    let mut n = 0;
    'outer: for row in m {
        for v in row {
            if *v < 0 { continue 'outer; }
            if *v > 9 { break 'outer; }
            n += v;
        }
        n += 1;
    }
    n
}

pub fn sh(s: &str) -> usize {
    let s = s.trim();
    let n = s.len();
    let n = n * 2;
    n
}

pub fn mt(x: Option<i32>) -> i32 {
    let y = match x { Some(v) => v + 1, None => 0 };
    if let Some(n) = x.map(|q| q * y) { return n; }
    y
}
