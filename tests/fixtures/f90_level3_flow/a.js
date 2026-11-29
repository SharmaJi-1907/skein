export function labeled(xs) {
  let n = 0;
  outer: for (const x of xs) {
    for (let i = 0; i < x; i++) {
      if (i === 2) continue outer;
      if (i > 5) break outer;
      n += i;
    }
    n++;
  }
  return n;
}

export function tryBoth(a) {
  try {
    return work(a);
  } catch (e) {
    return fail(e);
  } finally {
    cleanup(a);
  }
}

export function places(obj, key, list) {
  obj[key] = 1;
  list[key + 1] = obj;
  return list;
}

function work(a) { return a; }
function fail(e) { return e; }
function cleanup(a) { return a; }
