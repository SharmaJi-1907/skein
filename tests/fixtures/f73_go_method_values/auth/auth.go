package auth

type Auth struct {
	Strict bool
}

func (a *Auth) RequireClient(code int) {}

func (a *Auth) RequireAdmin(code int) {}
