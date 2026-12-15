package main

import (
	"net"
	"testing"

	"go.temporal.io/sdk/client"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// A server that refuses every call the way Temporal Cloud refuses a bad API key.
func refusingServer(t *testing.T, code codes.Code) string {
	t.Helper()
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := grpc.NewServer(grpc.UnknownServiceHandler(func(any, grpc.ServerStream) error {
		return status.Error(code, "refused by test server")
	}))
	go s.Serve(lis)
	t.Cleanup(s.Stop)
	return lis.Addr().String()
}

func TestDialErrorsThatShouldNotBeRetried(t *testing.T) {
	for _, code := range []codes.Code{codes.Unauthenticated, codes.PermissionDenied} {
		_, err := client.Dial(client.Options{HostPort: refusingServer(t, code), Namespace: "ns"})
		if err == nil {
			t.Fatalf("%v: expected the dial to fail", code)
		}
		if !permanentDialError(err) {
			t.Errorf("%v: %v should stop the worker, not be retried", code, err)
		}
	}
}

func TestDialErrorsThatShouldBeRetried(t *testing.T) {
	lis, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := lis.Addr().String()
	lis.Close() // nothing listening: like the NAS before its network is up
	_, err := client.Dial(client.Options{HostPort: addr, Namespace: "ns"})
	if err == nil || permanentDialError(err) {
		t.Errorf("connection refused should be retried, got %v", err)
	}
	_, err = client.Dial(client.Options{HostPort: refusingServer(t, codes.Unavailable), Namespace: "ns"})
	if err == nil || permanentDialError(err) {
		t.Errorf("unavailable should be retried, got %v", err)
	}
}
