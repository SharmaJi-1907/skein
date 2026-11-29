package app

type Client struct{}

func (c *Client) Do(n int) int { return n }

var (
	client  = &Client{}
	retries = 3
)

const (
	limit = 10
)

var single = &Client{}

func Run() int {
	single.Do(limit)
	return client.Do(retries)
}
