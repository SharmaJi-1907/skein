Rails.application.routes.draw do
  get "/profiles/:id", to: "profiles#show"
end
