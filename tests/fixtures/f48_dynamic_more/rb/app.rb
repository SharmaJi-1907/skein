require "sinatra"
require "net/ssh"
require_relative "mixins"

helpers do
  def current_user
    Account.find_current
  end
end

get "/me" do
  current_user
end

class Account
  include Greeting
  extend Finders

  def self.lookup
    find_current
  end

  def hello
    greet
  end

  def bad
    find_current
  end

  def top_level
    ::Finders.version
  end
end
