package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

func TestHoldOutcomes(t *testing.T) {
	for _, e := range experiments {
		t.Run(e.id, func(t *testing.T) {
			got, err := capture(e)
			if err != nil {
				t.Fatal(err)
			}
			byRole := make(map[string]recordedSpan)
			for _, s := range got.Spans {
				byRole[s.Role] = s
			}
			if len(byRole) != len(got.Spans) {
				t.Fatal("roles must be unique")
			}
			if got.TraceID == "" || got.Duration <= 0 {
				t.Fatal("missing trace ID or time")
			}
			_, confirmed := byRole["confirm"]
			if confirmed == e.timeout {
				t.Errorf("confirmation present on failed hold or missing on success")
			}
			expected := 201
			if e.timeout {
				expected = 504
			}
			if got.Status != expected || byRole["gateway"].Attrs["http.response.status_code"] != int64(expected) {
				t.Errorf("wrong gateway outcome: %d", got.Status)
			}
			for _, prefix := range []string{"catalog", "inventory"} {
				suffix := ""
				if prefix == "inventory" {
					suffix = ".1"
				}
				client := byRole[prefix+".client"+suffix]
				server := byRole[prefix+".server"+suffix]
				if server.ParentID == nil || *server.ParentID != client.ID || server.Service != prefix || client.Service != "gateway" {
					t.Fatalf("%s HTTP parent or service missing", prefix)
				}
			}
			backoff, retried := byRole["backoff"]
			second, secondCall := byRole["inventory.server.2"]
			if retried != (e.retry != "") || retried != secondCall {
				t.Fatal("unexpected retry path")
			}
			if retried {
				first := byRole["inventory.server.1"]
				if first.Attrs["http.response.status_code"] != int64(503) || first.Status != "error" || second.Attrs["http.response.status_code"] != int64(200) || second.Status != "ok" {
					t.Fatal("retry lost the original failure or the recovery")
				}
				want := int64(240)
				if e.retry == suggested {
					want = 20
				}
				if backoff.Attrs["delay_ms"] != want || backoff.Duration < float64(want)-0.1 {
					t.Fatalf("wrong retry delay: %v", backoff)
				}
			}
		})
	}
}

func TestPublicProjection(t *testing.T) {
	recorder := tracetest.NewSpanRecorder()
	tp := provider("gateway", recorder)
	defer tp.Shutdown(context.Background())
	ctx, server := start(context.Background(), tp.Tracer("test"), "gateway", "POST /holds", trace.SpanKindServer)
	server.SetAttributes(attribute.String("http.request.body", "private-note"))
	httpSpan(server, "POST", 201)
	got, err := snapshot(experiments[0], 201, recorder.Ended())
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "private-note") || strings.Contains(string(encoded), "http.request.body") {
		t.Fatal("private attribute escaped")
	}
	_, local := start(ctx, tp.Tracer("test"), "catalog.server", "GET /catalog", trace.SpanKindServer)
	httpSpan(local, "GET", 200)
	if _, err := snapshot(experiments[0], 201, recorder.Ended()); err == nil {
		t.Fatal("downstream server requires a remote parent")
	}
}

func TestRetryPolicy(t *testing.T) {
	for _, hint := range []string{"", "-10", "0", "zzz", "1000000"} {
		if got := retryDelay(suggested, hint); got != 240 {
			t.Errorf("unusable hint %q produced %d ms", hint, got)
		}
	}
	if delay := retryDelay(fixed, "20"); delay != 240 {
		t.Errorf("fixed delay became %d", delay)
	}
	if delay := retryDelay(suggested, "37"); delay != 37 {
		t.Errorf("valid hint gave %d", delay)
	}
}
