package main

import "os"

func queue() string {
	return os.Getenv("QUEUE_NAME")
}

func mode() string {
	return os.Getenv("ci_mode") // near miss: keys are case-sensitive
}
