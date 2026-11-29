package auth

type Suite struct {
	auth  *Auth
	limit int
}

func (s *Suite) assertRequest(f func(int), n int) { f(n) }

func (s *Suite) TestQueryToken() {
	s.assertRequest(s.auth.RequireClient, s.limit)
}

func (s *Suite) TestDirect() {
	s.auth.RequireAdmin(1)
}
