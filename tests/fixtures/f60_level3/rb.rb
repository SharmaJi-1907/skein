def f(items, limit)
  total = 0
  items.each do |it|
    next if it < 0
    total += it
  end
  while total > limit
    total -= 1
  end
  case total
  when 0 then return nil
  else total = 2
  end
  begin
    save(total)
  rescue IOError => err
    log(err)
  end
  total
end
