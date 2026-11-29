require "faraday"

def sync
  conn = Faraday.new(url: "http://app")
  conn.get("/profiles/4")
end
