# react-native-thread-inspector

A local flight recorder for React Native responsiveness. It keeps a short, bounded history of
instrumented work in your app process and, when the JS or main thread stalls, saves an **incident**:
a report saying what was running and how sure it is, plus a trace you can open in [Perfetto](https://ui.perfetto.dev).

Nothing leaves the device. Labels are static names (spans, module/method names, route names), never
user values or route params.

> Status: research prototype. Validated on a Galaxy S21 (Android 15) and iOS 26/27 simulators with
> React Native 0.88 (New Architecture, Hermes). Not yet production-proven.

## When to use it

Reach for it when a screen hangs and you cannot reproduce it on demand. Each incident gives you:

- **History before the stall.** The seconds leading up to it, on every instrumented thread, not
  only the moment it was caught.
- **Findings labelled by how strong the evidence is.** Spans on the stalled thread are kept apart
  from async work that only overlapped it, and time nothing explains is reported as unattributed.
- **Nothing to set up.** No account, no backend.

How it sits next to what you may already run:

- **Sentry, Crashlytics and other crash and performance services:** use it alongside them. They
  tell you the app hung on a screen, across all users. This tells you what each thread was doing
  in the seconds before, on one device, and how sure it is.
- **Profilers (Android Studio, Xcode Instruments, Perfetto, Flashlight):** they need the stall to
  happen while you record. This is already on when it happens.

What it does not do: no data from your users' devices in one place, no alerting, no crash capture.

## What a report looks like

A real incident from a Galaxy S21 release build: navigating to a screen with 6,000 views stalled
the JS thread for 217.7 ms. `incident.json`, trimmed:

```jsonc
{
  "triggers": [{ "source": "js_long_task", "thread_name": "RN JS", "duration_ns": 217743653 }],
  "analysis": [{
    "attributed_ns": 15145962,     // 15.1 ms
    "unattributed_ns": 202597691,  // 202.6 ms
    "findings": [
      { "relation": "direct_containment", "label": "fabric.commit_and_layout", "overlap_ns": 15008039 },
      { "relation": "temporal_association", "label": "navigation.navigate", "overlap_ns": 216971500 }
    ],
    "unknowns": [
      "Part of the interval has no instrumented span on the stalled thread.",
      "No stack samples were captured; work inside spans is not attributed."
    ]
  }]
}
```

The navigation span overlapped the whole stall, but it is an async span, so the report calls it a
temporal association and leaves 202.6 ms unattributed instead of blaming navigation. Merging a
Hermes sampling session into the same incident (`rnti merge`) shows where that time went: 22
samples, 36% in `[HostFunction] createNode`, 18% in `[HostFunction] completeRoot`, most of the rest in
React render.

The full incident is in
[`benchmarks/results/2026-11-15-s21-sampled-big-tree`](./benchmarks/results/2026-11-15-s21-sampled-big-tree/incident-84a9f476-1),
and [RESEARCH.md](./RESEARCH.md) explains what the tool can and cannot prove.

## Install

```sh
yarn add react-native-thread-inspector
cd ios && pod install
```

Requires React Native 0.88 or newer, the New Architecture and Hermes.

To try it without an app of your own, clone the repo and run the example:

```sh
yarn
yarn example android # or: yarn example ios
```

## Use

```ts
import * as TI from 'react-native-thread-inspector';

const capabilities = TI.start({
  incidentThresholdMs: { js: 200, main: 200 },
});

TI.measureSync('feed.parse', () => parse(json)); // span around JS work
TI.mark('cache.miss');                           // instant
TI.trackNavigation(navigationRef);              // React Navigation

TI.onIncidentSaved(({ path }) => {
  const { report } = TI.readIncident(path);
  console.log(report.analysis[0].findings[0]);
});
```

`start()` returns what this build and platform can actually observe, each entry `available`,
`partial`, `disabled` or `unavailable`, with a reason.

### Optional adapters

| Option | Records | Cost / caveat |
| --- | --- | --- |
| `turboModules: true` | Sync calls and async execution of every native module | Installs RN's single global TurboModule perf logger, replacing one another SDK set |
| `fabric: true` | Fabric commit+layout spans, mount-reported instants | Read-only hooks; mount *duration* is not observable |
| `TI.sampling.start(hz)` / `stop()` | Hermes JS stack samples for a bounded session | Separate overhead; Android ignores `hz` (~100 Hz) |
| `jsStacks: true` | Hermes JS stack samples around every incident, saved with it | About 6% of one core on an idle Galaxy S21; see below |
| `useObservedCommit(name)` / `<ObservedCommit>` | Commit timestamp of one instrumented subtree | Not all React commits, not render time, not display time |

### JS stacks with every incident

A stall with no span around it is reported as unattributed time. With `start({ jsStacks: true })`
the Hermes sampler stays on while the app is in the foreground, and each incident is saved with
the samples around it, in `js-stacks/`. `rnti merge <incident-dir>` then shows where the time went,
with no sampling session to start by hand. Until then, `incident.json` lists the unmerged stacks
under `unknowns`.

- The sampler runs at about 100 Hz and is restarted every 30 s, so its memory stays flat. On an
  idle Galaxy S21 it added about 60 ms of CPU per second, 6% of one core. Under the benchmark's
  active workload the difference was too small to measure
  ([results](./benchmarks/results/2026-11-20-s21-js-stacks.txt)).
- An incident grows by up to about 0.5 MB.
- Hermes has one sampler per process. `TI.sampling.start()` and `rnti record` take it over until
  they stop, and incidents in between get no stacks. Another SDK that stops the sampler leaves
  gaps the same way.
- Sampling stops in the background, 5 s after the app leaves the screen on Android.

### Uploading incidents

`rnti pull` needs the device on a cable. To get incidents from testers' phones, give `start()` a
destination:

```ts
TI.start({
  upload: {
    url: 'https://uploads.example.com/rnti/{name}',
    headers: { Authorization: `Bearer ${token}` },
  },
});
```

- Each saved incident is sent as one `PUT` of `incident-<session>-<id>.tar.gz` (`incident.json`,
  `trace.json` and `js-stacks/`, under the incident's folder name). `{name}` in the URL becomes
  that file name; the `X-Rnti-Incident` header carries the folder name.
- Sent from a native background thread after the incident is saved, never during the stall.
- An incident that fails to send is retried on the next `start()`; one that is sent is not sent
  again. Archives over 5 MB and incidents the server refuses with a 4xx (other than 408 and 429)
  are skipped and logged.
- Use `https`. Plain `http` is reported as `partial`: iOS and Android block it unless the app
  allows cleartext traffic.
- `upload` is reapplied on every `start()`, so a new token in `headers` takes effect; a `start()`
  without it turns uploads off.
- Off unless `upload` is set. The library ships no backend: the URL is your own endpoint or
  storage that accepts a `PUT`. Android needs the `INTERNET` permission.
- Uploaded incidents stay on the device and still count against `maxIncidents`.
- To read them, copy the archives to a local folder with your storage's own tool (`aws s3 sync`,
  `gsutil rsync`), then run `rnti pull --from <folder>`. It unpacks each into `rnti-data/` in the
  layout a device pull writes and skips incidents already there. It refuses archives with entries
  outside one incident folder, and never overwrites a local copy that differs.

### Native spans

Native work without a span shows up only as unattributed time. Wrap it in a span from app code; the calls do nothing until `start()` has run.

```kotlin
import com.threadinspector.RNThreadInspector

val image = RNThreadInspector.measure("image.decode") { decode(bytes) }
```

```swift
import ThreadInspector

let image = try RNThreadInspector.measure("image.decode") { try decode(data) }
```

A span on the stalled thread is reported as `direct_containment`. For work that starts on one thread and finishes on another, pass the same flow id to each span, and the report links them as `explicit_flow`:

```swift
let flow = RNThreadInspector.newFlow()
queue.async { RNThreadInspector.measure("upload.encode", flowId: flow) { encode() } }
```

`begin`/`end` cover work that does not fit in a block, and `nameCurrentThread` names a worker thread in the trace. Objective-C uses the same class: `[RNThreadInspector measure:@"image.decode" block:^{ ... }]`.

## What an incident contains

`incident.json` (`rnti.incident/1`):

- **triggers**: JS watchdog, main watchdog, or JS long task, with onset, detection, end, and what was
  measured (watchdogs measure probe queue delay, not CPU time).
- **analysis** per trigger: findings with a relation —
  `direct_containment` (span on the stalled thread), `explicit_flow` (shared propagated ID), or
  `temporal_association` (only overlapped in time) — attributed vs unattributed time, and a list of unknowns.
- **screen** at detection and transitions in the window.
- **coverage**: per-thread ring stats, overwritten and dropped event counts.

`trace.json` is Chrome trace format; open it in Perfetto. On Android 8.0+ it has a `rnti.frames`
track: every frame the app's window drew, from intended vsync to the end of the app's work on it
(`FrameMetrics`), named `frame.slow` when it missed its deadline (before Android 12, when it took over two
refresh periods). That is not when the frame reached
the display, and a screen that draws nothing has no frames to drop. It costs about 6 ms of CPU per
second while a Galaxy S21 draws about 73 frames a second
([results](./benchmarks/results/2026-11-23-s21-frame-timings.txt)). On iOS the trace has main run
loop busy intervals instead.

## Command line

```sh
npx rnti record start android <app-id>   # or: ios <bundle-id> (booted simulator)
npx rnti record stop android <app-id>
npx rnti pull android <app-id>           # or: ios <bundle-id> [--device <udid>]
npx rnti pull --from <dir>               # uploaded .tar.gz archives
npx rnti top <session-dir>
npx rnti diff <session-a> <session-b>
npx rnti merge <incident-dir> [<session-dir>]
```

- `record start|stop` starts or stops a Hermes sampling session in a running app, with no button
  or rebuild. The app must opt in with `start({ remoteSampling: true })`. On Android only adb shell
  can send the command. On iOS it works on simulators only, where any process can post it; on a
  device `start()` reports it `unavailable` and does not listen. `stop()` stops listening. Both print the app's reply, with the session path after `stop`; an app that did not opt in
  fails after 5 s. Sampling runs at 100 Hz on iOS; Android's profiler has no rate setting.
- `pull` copies saved incidents and sampling sessions into `rnti-data/` (`--out`, `--device`). It
  only reads from the device. On iOS it reads the booted simulator, or the simulator or
  iPhone whose UDID is given with `--device`; an iPhone needs a development build.
- `top` summarizes one sampling session: CPU time per thread, how often the JS thread had a stack,
  hot path, and top frames by self time. Samples from before the session started are dropped and
  counted.
- `diff` compares the self-time shares of two sessions from the same build.
- `merge` writes `trace.sampled.json` (adds a reconstructed JS stack track) and `samples.json` (hot
  path and top frames per stall) into the incident. Without a session it uses the samples the app
  saved with the incident (`jsStacks: true`).

`top` and `diff` take `--top <n>` and `--json`. Absolute bundle paths are stripped from frame names;
unnamed functions appear as `(anonymous @<bytecode address>)`.

### CPU by thread

A sampling session also records how much CPU time each thread used between `sampling.start()` and
`stop()`, and on Android how often it was switched out, so `top` shows where the CPU went when it
was not in JS:

```
CPU over 2725.3 ms: process 1788.1 ms (65.6% of one core), 18 threads used CPU
    cpu ms   core  vol/s  invol/s  thread
    1110.3  40.7%     73       65  spector.example (tid 5384)
     366.0  13.4%    109       16  mqt_v_js (tid 5408, JS thread)
      96.9   3.6%     65        5  RenderThread (tid 5396)
      43.1   1.6%    185        3  hermes-sampling (tid 5486)
```

It says which thread was busy, not which function. Names are the ones the OS has, so the Android
main thread shows as the end of the package name and most iOS worker threads are unnamed. A thread
that exits before `stop()` is counted only in the process total.

`vol/s` counts the times a thread gave up the CPU to wait (sleep, lock, I/O); `invol/s` counts
the times it was preempted. Moderate CPU with a high `vol/s` is a thread woken often for small
jobs. iOS has no per-thread count, so its sessions have no switch columns.

### Source maps

Release bundles leave many frames unnamed. `top`, `diff` and `merge` take `--sourcemap <file>` to
name frames from the sources, as `function (package/File.js)`:

```sh
npx rnti top <session-dir> --sourcemap android/app/build/generated/sourcemaps/react/release/index.android.bundle.map
```

It must be the composed Hermes map of the same build. The CLI checks that by comparing the function
names Hermes kept in the bytecode with the ones the map gives, and refuses a map where fewer than
half agree (`--allow-unverified` overrides). A frame is named after the source function at the
sampled address, so a function Hermes inlined shows under its own name, not its caller's. Run it
inside the app project: it uses the `metro-symbolicate` that React Native installs.

## Storage and privacy

- Incidents: app container (`Application Support/rnti-incidents` on iOS, app external files on
  Android), capped by `maxIncidents` (default 20). Sampling sessions are capped by `maxSessions`
  (default 5); `sampling.stop()` returns `removedSessions`, the number of older ones it deleted.
- `TI.deleteIncident(path)` and `TI.clearData()` remove saved data.
- iOS privacy manifest declares system boot time (35F9.1) and file timestamp (C617.1) API use; no
  data collection or tracking.
- Nothing leaves the device unless `upload` is set. When it is, the app sends incidents to its
  own destination, so the app's privacy manifest and policy cover it. An incident holds span and
  mark labels, screen names, thread names and device model, never route params.

## Limits

- Native work without a span is visible only as unattributed time.
- Android native view mounting time is not observable through Fabric hooks.
- React `<Profiler>` timings are unavailable in standard production builds.
- Overhead budgets are being measured; see `benchmarks/`. An idle app costs about 6 ms of CPU
  per second on a Galaxy S21: the watchdog skips probes to threads that have used no CPU, and
  checks each one at least every 500 ms. With `jsStacks: true` the JS thread is never idle, so
  its probes are never skipped. A thread that blocks within one probe interval of its last
  answer, after using less than about 50 µs of CPU, is caught at the next 500 ms check.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Quick start: `yarn && yarn test`.

## License

MIT
