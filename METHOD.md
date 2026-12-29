# How the library hold is timed

## Where the spans come from

Each request starts a fresh gateway, catalog service and inventory service on separate loopback listeners in one Go process. This keeps the clocks aligned and the services local. Each service has its own OpenTelemetry tracer provider. The gateway injects W3C Trace Context into outgoing HTTP requests. The downstream services extract that header, so a server span has a remote client parent even on one machine.

The gateway receives `POST /holds`, starts the two lookups in parallel, then waits for both. Each lookup has a client span, a server span and an internal read. Successful requests have one final confirmation span. The simulated reads and confirmation use timers. The actual HTTP exchanges, callback scheduling, trace propagation and measured timestamps come from the running program.

| Recording | Controlled event | Gateway response |
| --- | --- | --- |
| Healthy | Catalog reads for 80 ms and inventory for 28 ms | 201 |
| Slow hold | Inventory returns 503 once. The gateway waits 240 ms and retries once. | 201 |
| Shorter wait | The same first attempt returns 503. The gateway uses the fixture's 20 ms retry hint. | 201 |
| Late read | Catalog reads for 330 ms while inventory proceeds normally. | 201 |
| Timeout | Inventory waits for its 300 ms context deadline, then returns 504. | 504 |

In both retry experiments, inventory spends 8 ms before the 503 and 28 ms on its second attempt. The local service signals the delay with a custom `X-Retry-In-Ms` header. The fixture deliberately makes the second attempt succeed. These cases cannot tell you how soon an actual overloaded service would recover.

The in-memory recorder projects each span into a compact [JSON representation](cmd/capture/recording.go). Only synthetic trace and span IDs, operation metadata, relative times and approved attributes are included. It omits wall-clock timestamps, HTTP bodies, hostnames, addresses, ports and raw headers. The browser's JSON download uses this format. It is a teaching format, separate from OTLP.

## What the timeline means

The root span measures the gateway handler from the start of the hold to its recorded outcome. It excludes startup and the trip from the requesting client to the gateway. Every bar uses milliseconds from that start. For reproducible arithmetic, the analyzer works in whole microseconds.

The five example requests have one known fork and join. Everything after the join runs in sequence. That shape determines which accounting rules apply.

- **Elapsed time** is the duration of the root. Nested client and server bars measure overlapping parts of the same call.
- **Own time** subtracts the union of a span's direct child intervals. Subtracting each child separately would count the shared interval twice.
- **Overlap** is the shared length of the two lookup intervals. It starts at the later start and ends at the earlier end.
- **Blocking time** assigns the parallel part to the branch that finishes last. Any dispatch time before that branch starts stays with the gateway. Within the selected branch, each nested step receives its own time. The earlier branch receives zero blocking time. Thus all blocking times add up to elapsed time. If two branches finish in the same microsecond, the analyzer assigns that interval to the catalog for a reproducible accounting choice.
- **Error count** counts error spans. One failed HTTP exchange may mark several nested spans as errors even if the gateway eventually succeeds.

The longest single operation and the last branch to finish can differ. The analyzer handles only this fork and join. It does not infer arbitrary dependencies from span parents.

## What changed when the retry wait fell

For the two saved examples, the fixed retry produced a 291.053 ms hold. The gateway spent 240.549 ms in backoff. With the shorter wait the hold took 93.016 ms. The catalog finished last in that recording. The catalog work had previously overlapped the inventory wait, so cutting 220 ms from the configured delay did not save 220 ms on the request.

A separate local check ran `npm run measure` on macOS arm64 with Go 1.27.4. Each of five rounds launched fresh services for each case in the order healthy, retry, slow catalog, timeout and shorter retry. The two retry scenarios therefore alternate. All ten retry-path requests included the first 503, a successful second attempt and the final 201. All five planned deadline cases returned 504.

| Retry policy | Requests | Median hold | Hold range | Median backoff | Last lookup |
| --- | ---: | ---: | ---: | ---: | --- |
| Fixed | 5 | 294.931 ms | 290.763–302.196 ms | 241.047 ms | Inventory in all five |
| Service hint | 5 | 92.556 ms | 92.115–93.582 ms | 21.034 ms | Catalog in all five |

These observations test whether the analyzer follows the change in the blocking branch. Local scheduling, connection setup and the deliberately injected delays influence the results. Five cases per policy cannot establish a production latency target or a safe retry strategy.
