function f(items: number[], limit: number): number {
  let total: number = 0;
  while (total < limit) {
    total++;
    if (total > 10) break;
  }
  switch (total) {
    case 1:
      return 1;
    default:
      total = 2;
  }
  return total;
}
