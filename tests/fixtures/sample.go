package main

import (
	"fmt"
	"strings"
)

// ProcessData transforms input data.
func ProcessData(input string, count int) string {
	return strings.Repeat(input, count)
}

// helper is an unexported function.
func helper(s string) string {
	return strings.TrimSpace(s)
}

// Server represents an HTTP server.
type Server struct {
	Host string
	Port int
}

// Start launches the server.
func (s *Server) Start() error {
	fmt.Printf("Starting on %s:%d\n", s.Host, s.Port)
	return nil
}
