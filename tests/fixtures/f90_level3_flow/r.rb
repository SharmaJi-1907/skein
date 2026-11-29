def rr(b)
  x = b.x
  total = 0
  if x
    total += 1
  else
    total = 2
    total += x
  end
  total
end
