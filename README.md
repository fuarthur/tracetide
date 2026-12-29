# TraceTide

[Open the interactive trace lab](https://fuarthur.github.io/tracetide/)

A campus library checks its catalog and inventory at the same time. Both lookups finish successfully, but one hold takes over three times as long as another. Which operation held it up?

Choose **Slow hold**, open **Retry wait**, then answer the question next to the timeline. Switch to **Shorter wait** to see which lookup now finishes last. Try **Timeout** to see why a failed request has no confirmation step.

The demo replays five recorded requests. Each came from three Go HTTP services running on one machine. They use OpenTelemetry to record nested work, propagate the trace across HTTP calls and capture injected delays and errors. The site runs in your browser without a collector, an account or a live backend. No books are reserved.

<details>
<summary>Preview the demo</summary>

![A request timeline shows an inventory retry running in parallel with a catalog lookup.](docs/preview.png)

</details>

## Explore the measurements

- [Recordings](recordings/traces.json) contain 57 spans across the five requests. Download any one as JSON in the lab.
- [Timing model and experiment](METHOD.md) explain why adding every span overstates the wait.
- [Capture program](cmd/capture/experiment.go) starts the services, runs each scenario and shuts them down.
- [Analyzer](engine/analysis.mjs) separates time inside a span from time spent waiting for parallel work.

## Run the site

Use Node.js 22 or newer. Building the site from the included data requires no package installation.

```sh
node scripts/build.mjs
python3 -m http.server --bind 127.0.0.1 --directory dist 8000
```

Open <http://127.0.0.1:8000/>. The files in `dist/` also work under a project subpath.

## Capture local requests

Use Go 1.26 or newer and Node.js. The first capture downloads the Go modules in `go.mod`.

```sh
node scripts/capture.mjs --check
npm run measure
```

The check validates a fresh set of recordings in memory. The second command repeats the scenarios five times and reports the retry comparisons. Both leave the checked-in data intact. To replace the example recordings and rebuild the site, run `npm run record && npm run build`. Trace IDs and timings change with every capture.

## Run the tests

```sh
go mod verify
go vet ./...
go test -race -count=1 ./...
npm ci --ignore-scripts
npm test
npx playwright install chromium
npm run test:browser
```

If you already have Chromium, skip its installation and set `CHROMIUM_PATH` to the executable. The browser tests serve the site under `/tracetide/` and exercise the investigation, comparison, download and reset flows at phone and desktop widths. They include automated axe accessibility checks.

## Development

I used AI assistance to build this educational project. Its retry timings are deliberately controlled. The results describe only this local fixture.

[Figtree](web/fonts/OFL.txt) is bundled locally under the SIL Open Font License.

## Publish the demo

Run the **Publish TraceTide demo** workflow on a tested `main` commit. The build publishes only the static files in `dist/` and the link preview image. A push runs the checks without replacing the live site.
