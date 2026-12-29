package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

type experiment struct {
	id, label   string
	slowCatalog bool
	retry       policy
	timeout     bool
}

type policy string

const (
	fixed         policy = "fixed"
	suggested     policy = "service hint"
	hintHeader           = "X-Retry-In-Ms"
	serviceHint          = 20
	fixedDelay           = 240
	attemptHeader        = "X-Lookup-Attempt"
)

var experiments = []experiment{
	{id: "healthy", label: "Healthy hold"},
	{id: "retry", label: "Inventory retry", retry: fixed},
	{id: "catalog", label: "Slow catalog", slowCatalog: true},
	{id: "timeout", label: "Inventory timeout", timeout: true},
	{id: "mitigated", label: "Shorter retry", retry: suggested},
}

func provider(name string, recorder *tracetest.SpanRecorder) *sdktrace.TracerProvider {
	return sdktrace.NewTracerProvider(
		sdktrace.WithResource(resource.NewSchemaless(attribute.String("service.name", name))),
		sdktrace.WithSampler(sdktrace.AlwaysSample()),
		sdktrace.WithSpanProcessor(recorder),
	)
}

func start(ctx context.Context, tracer trace.Tracer, role, name string, kind trace.SpanKind) (context.Context, trace.Span) {
	return tracer.Start(ctx, name, trace.WithSpanKind(kind), trace.WithAttributes(attribute.String("role", role)))
}

func finish(span trace.Span, status int) {
	if status >= 400 {
		span.SetStatus(codes.Error, http.StatusText(status))
	} else {
		span.SetStatus(codes.Ok, "")
	}
	span.End()
}

func httpSpan(span trace.Span, method string, status int) {
	span.SetAttributes(attribute.String("http.request.method", method), attribute.Int("http.response.status_code", status))
	finish(span, status)
}

type lookup struct {
	name       string
	experiment experiment
	tracer     trace.Tracer
}

func role(name, kind string, attempt int) string {
	if name == "inventory" {
		return fmt.Sprintf("%s.%s.%d", name, kind, attempt)
	}
	return name + "." + kind
}

func (l lookup) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	attempt, err := strconv.Atoi(r.Header.Get(attemptHeader))
	if err != nil || attempt < 1 || attempt > 2 || r.Method != "GET" || r.URL.Path != "/"+l.name {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	ctx := propagation.TraceContext{}.Extract(r.Context(), propagation.HeaderCarrier(r.Header))
	ctx, server := start(ctx, l.tracer, role(l.name, "server", attempt), "GET /"+l.name, trace.SpanKindServer)
	server.SetAttributes(attribute.Int("attempt", attempt))
	status := l.read(ctx, attempt)
	if status == http.StatusServiceUnavailable {
		w.Header().Set(hintHeader, strconv.Itoa(serviceHint))
		server.SetAttributes(attribute.Int("retry_hint_ms", serviceHint))
	}
	httpSpan(server, "GET", status)
	w.WriteHeader(status)
}

func (l lookup) read(ctx context.Context, attempt int) int {
	operation := "Read catalog"
	if l.name == "inventory" {
		operation = "Check shelf"
	}
	_, span := start(ctx, l.tracer, role(l.name, "read", attempt), operation, trace.SpanKindInternal)
	delay, status := 28, http.StatusOK
	switch {
	case l.name == "catalog":
		delay = 80
		if l.experiment.slowCatalog {
			delay = 330
		}
	case l.experiment.timeout:
		deadline, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
		defer cancel()
		span.SetAttributes(attribute.Int("deadline_ms", 300))
		<-deadline.Done()
		finish(span, http.StatusGatewayTimeout)
		return http.StatusGatewayTimeout
	case l.experiment.retry != "" && attempt == 1:
		delay, status = 8, http.StatusServiceUnavailable
	}
	span.SetAttributes(attribute.Int("delay_ms", delay))
	time.Sleep(time.Duration(delay) * time.Millisecond)
	finish(span, status)
	return status
}

type upstream struct {
	name     string
	retry    policy
	endpoint *httptest.Server
	gateway  trace.Tracer
}

func (u upstream) attempt(ctx context.Context, n int) (int, string) {
	ctx, span := start(ctx, u.gateway, role(u.name, "client", n), "GET /"+u.name, trace.SpanKindClient)
	span.SetAttributes(attribute.Int("attempt", n))
	req, err := http.NewRequestWithContext(ctx, "GET", u.endpoint.URL+"/"+u.name, nil)
	if err != nil {
		finish(span, http.StatusBadGateway)
		return http.StatusBadGateway, ""
	}
	propagation.TraceContext{}.Inject(ctx, propagation.HeaderCarrier(req.Header))
	req.Header.Set(attemptHeader, strconv.Itoa(n))
	resp, err := u.endpoint.Client().Do(req)
	if err != nil {
		finish(span, http.StatusBadGateway)
		return http.StatusBadGateway, ""
	}
	_, err = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if err != nil {
		finish(span, http.StatusBadGateway)
		return http.StatusBadGateway, ""
	}
	httpSpan(span, "GET", resp.StatusCode)
	return resp.StatusCode, resp.Header.Get(hintHeader)
}

func retryDelay(strategy policy, hint string) int {
	ms, err := strconv.Atoi(hint)
	if strategy == suggested && err == nil && ms > 0 && ms < fixedDelay {
		return ms
	}
	return fixedDelay
}

func (u upstream) check(ctx context.Context) int {
	ctx, branch := start(ctx, u.gateway, u.name, "Check "+u.name, trace.SpanKindInternal)
	status, hint := u.attempt(ctx, 1)
	if u.name == "inventory" && status == http.StatusServiceUnavailable {
		delay := retryDelay(u.retry, hint)
		_, span := start(ctx, u.gateway, "backoff", "Retry backoff", trace.SpanKindInternal)
		span.SetAttributes(attribute.Int("delay_ms", delay), attribute.String("retry_policy", string(u.retry)))
		time.Sleep(time.Duration(delay) * time.Millisecond)
		finish(span, http.StatusOK)
		status, _ = u.attempt(ctx, 2)
	}
	finish(branch, status)
	return status
}

func hold(tracer trace.Tracer, catalog, inventory upstream) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/holds" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		ctx, root := start(r.Context(), tracer, "gateway", "POST /holds", trace.SpanKindServer)
		first := make(chan int, 1)
		go func() { first <- catalog.check(ctx) }()
		inventoryStatus := inventory.check(ctx)
		catalogStatus := <-first
		status := http.StatusCreated
		switch {
		case catalogStatus != http.StatusOK:
			status = catalogStatus
		case inventoryStatus != http.StatusOK:
			status = inventoryStatus
		default:
			_, confirm := start(ctx, tracer, "confirm", "Confirm hold", trace.SpanKindInternal)
			confirm.SetAttributes(attribute.Int("delay_ms", 10))
			time.Sleep(10 * time.Millisecond)
			finish(confirm, status)
		}
		httpSpan(root, "POST", status)
		w.WriteHeader(status)
	}
}

func capture(e experiment) (recording, error) {
	recorder := tracetest.NewSpanRecorder()
	var providers []*sdktrace.TracerProvider
	defer func() {
		for _, p := range providers {
			p.Shutdown(context.Background())
		}
	}()
	tracerFor := func(name string) trace.Tracer {
		p := provider(name, recorder)
		providers = append(providers, p)
		return p.Tracer("tracetide")
	}
	gateway := tracerFor("gateway")
	service := func(name string) upstream {
		handler := lookup{name, e, tracerFor(name)}
		return upstream{name: name, retry: e.retry, endpoint: httptest.NewServer(handler), gateway: gateway}
	}
	catalog := service("catalog")
	defer catalog.endpoint.Close()
	inventory := service("inventory")
	defer inventory.endpoint.Close()
	app := httptest.NewServer(hold(gateway, catalog, inventory))
	defer app.Close()
	client := app.Client()
	client.Timeout = 4 * time.Second
	resp, err := client.Post(app.URL+"/holds", "application/json", nil)
	if err != nil {
		return recording{}, err
	}
	resp.Body.Close()
	expected := http.StatusCreated
	if e.timeout {
		expected = http.StatusGatewayTimeout
	}
	if resp.StatusCode != expected {
		return recording{}, fmt.Errorf("%s: got status %d, expected %d", e.id, resp.StatusCode, expected)
	}
	return snapshot(e, resp.StatusCode, recorder.Ended())
}
