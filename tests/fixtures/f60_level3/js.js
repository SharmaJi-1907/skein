function f(items, limit) {
  let total = 0;
  for (const it of items) {
    if (it < 0) continue;
    else if (it > limit) break;
    total += it;
  }
  try {
    save(total);
  } catch (err) {
    log(err);
  }
  const g = (x) => x + total;
  { let total = 5; use(total); }
  if (total === 0) return null;
  return g(total);
}
