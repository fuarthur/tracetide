package main

import (
	"cmp"
	"fmt"
	"slices"

	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

type recording struct {
	ID       string         `json:"id"`
	Label    string         `json:"label"`
	TraceID  string         `json:"traceId"`
	Status   int            `json:"status"`
	Duration float64        `json:"duration"`
	Spans    []recordedSpan `json:"spans"`
}

type recordedSpan struct {
	ID       string         `json:"id"`
	ParentID *string        `json:"parentId"`
	Role     string         `json:"role"`
	Service  string         `json:"service"`
	Name     string         `json:"name"`
	Kind     string         `json:"kind"`
	Start    float64        `json:"start"`
	Duration float64        `json:"duration"`
	Status   string         `json:"status"`
	Attrs    map[string]any `json:"attrs"`
}

func snapshot(e experiment, status int, spans []sdktrace.ReadOnlySpan) (recording, error) {
	if len(spans) == 0 {
		return recording{}, fmt.Errorf("%s: no spans were recorded", e.id)
	}
	slices.SortFunc(spans, func(a, b sdktrace.ReadOnlySpan) int {
		return cmp.Compare(a.StartTime().UnixNano(), b.StartTime().UnixNano())
	})
	root := spans[0]
	if root.Parent().IsValid() || root.Name() != "POST /holds" {
		return recording{}, fmt.Errorf("missing gateway root")
	}
	result := recording{ID: e.id, Label: e.label, TraceID: root.SpanContext().TraceID().String(), Status: status}
	for i, span := range spans {
		if span.SpanContext().TraceID() != root.SpanContext().TraceID() {
			return recording{}, fmt.Errorf("%s started a disconnected trace", span.Name())
		}
		service, _ := span.Resource().Set().Value("service.name")
		start := span.StartTime().Sub(root.StartTime()).Microseconds()
		end := span.EndTime().Sub(root.StartTime()).Microseconds()
		item := recordedSpan{
			ID:      span.SpanContext().SpanID().String(),
			Service: service.AsString(), Name: span.Name(), Kind: span.SpanKind().String(),
			Start: float64(start) / 1000, Duration: float64(end-start) / 1000,
			Status: "ok", Attrs: make(map[string]any),
		}
		if i > 0 {
			if !span.Parent().IsValid() || span.Parent().IsRemote() != (span.SpanKind() == trace.SpanKindServer) {
				return recording{}, fmt.Errorf("broken span propagation at %s", span.Name())
			}
			id := span.Parent().SpanID().String()
			item.ParentID = &id
		}
		if span.Status().Code == codes.Error {
			item.Status = "error"
		}
		for _, attr := range span.Attributes() {
			switch attr.Key {
			case "role":
				item.Role = attr.Value.AsString()
			case "http.request.method", "http.response.status_code", "attempt", "delay_ms", "retry_hint_ms", "retry_policy", "deadline_ms":
				item.Attrs[string(attr.Key)] = attr.Value.AsInterface()
			}
		}
		result.Spans = append(result.Spans, item)
	}
	result.Duration = result.Spans[0].Duration
	return result, nil
}
