# What a React Native freeze recorder can prove

A case study of an in-process "flight recorder" for React Native responsiveness: how it detects
stalls, what it can attribute them to, and where its evidence ends.

December 2026, version 0.5.0. React Native 0.88.1 (New Architecture, bridgeless, Hermes).
Everything measured here ran on one Galaxy S21 (Android 15, release build) and on iOS 26 and 27
simulators. No physical iPhone yet ([#49](https://github.com/abboskhon-dev/react-native-thread-inspector/issues/49)).

## The question

When a React Native app freezes in a release build, the usual tools are either gone (DevTools is
a development tool) or too expensive to leave running (system traces, sampling profilers). By the
time someone reproduces the freeze with a profiler attached, the interesting part is over.

The question studied here is narrow:

> Can a small in-process recorder keep a few seconds of history, notice a JS or main-thread
> stall on its own, and save a report that says what was running, without claiming more than
> it saw?

Detection turned out to be the smaller problem: a timer and a queue are enough to notice that a
thread has stopped answering. Explaining *why* it stopped is mostly not possible from inside the
process. Most of the work reported here therefore concerns the second half of the question, how
the recorder states the limits of what it observed.

## Related work

Stall detection and in-app profiling are established. The comparison below is based on each
tool's documentation; the tools were not run side by side.

- **Sentry's React Native SDK** documents hang and long-task detection, profiling and TurboModule
  timing, and keeps adding to them.
- **Margelo's release profiler** captures Hermes profiles in release builds.
- **Android's `ProfilingManager` and Perfetto** give system-level traces.
- **MetricKit** reports hang diagnostics on iOS.
- **Flashlight, Shopify's performance library** and others measure screens and frames.

The contribution claimed is therefore not the category but a combination of four properties:

- history captured *before* the stall, not from the moment someone started recording;
- every finding labelled with how it relates to the stall;
- tests that fail if the report claims more than the events support;
- no backend. Incidents are files on the device, and they leave it only if the app names a URL.

## How it works

This section describes the mechanism the findings refer to. Files are in `cpp/core` unless
noted. The core is C++ shared by both platforms; iOS and Android add the code
that posts to their own queues.

### One event is 64 bytes

Every recorded thing is the same fixed-size struct (`Event.h`, with a `static_assert` on the
size):

```
ts, dur              8 + 8   start and duration, in ns
spanId, flowId       8 + 8   pairs a begin with its end; links spans across threads
arg0, arg1           8 + 8   integers
tid, label           4 + 4   thread id; index into the label table
runtimeGen, flags    2 + 2
kind, category       1 + 1
clockSegment, pad    1 + 1
```

`kind` is one of begin, end, complete (a span with a known duration), instant, async begin, async
end, or counter. `runtimeGen` and `clockSegment` are reserved and nothing writes them yet.

There is no string in an event. A label is a 32-bit index into a table that holds at most 4096
names; past that, new labels become `(unknown)` and the overflow is counted. An event therefore has
no field that could hold a user value, only two integers and a name chosen in code. Interning takes
a mutex, so callers do it once and keep the id. The JS API caches ids in a `Map`, so
`measureSync('feed.parse', …)` reaches the table on its first call only.

Timestamps come from one clock per platform, `CLOCK_MONOTONIC` on Android and `CLOCK_UPTIME_RAW`
on Apple. JS times (long-task entries from `performance.now()`) are converted with an offset
measured at `start()`: seven native clock reads, each bracketed by two `performance.now()` calls,
keeping the narrowest bracket. Half its width is stored as the uncertainty.

### One ring per thread, with a wait-free writer

Recording happens on threads the library does not own: JS, main, React Native's native-module
threads and the app's workers. The design constraint is that none of them waits on the
recorder.

- **Binding.** A thread takes a ring from a pool of 16 on its first event and keeps it in a
  `thread_local`. That first event takes a mutex and may allocate the ring; no later event does
  either. A 17th thread gets no ring: its events are dropped and counted (`droppedNoRing`). When a
  thread exits, its ring goes back to the pool.
- **Size.** 2048 slots by default, rounded up to a power of two. A slot is a sequence word plus
  the event's eight words, 72 bytes, so a ring is 144 KiB. Rings are allocated lazily, so memory
  follows the number of threads that record.
- **Writing** (`EventRing::push`). Each slot is guarded by its own sequence word, in the style of
  a seqlock. For write position `pos` the writer stores `2·pos + 1` in the slot's sequence word,
  copies the eight words, stores `2·pos + 2`, then advances the head. That is eleven stores, with
  no loop, no compare-and-swap and no lock. The oldest event is overwritten.
- **Reading** (`EventRing::collect`). A reader walks from `head − capacity` to `head`. For each
  position it expects the sequence word to be exactly `2·pos + 2` both before and after copying
  the slot. Anything else means the writer was in the middle of that slot, or has already lapped
  it. The reader does not retry: it counts the slot as `skipped` and moves on. Because the
  sequence encodes the position, a torn slot and a reused slot fail the same check.

  Every word in a slot is a `std::atomic`, so the concurrent read is defined behaviour rather than
  a race the compiler is free to break, and ThreadSanitizer checks it.
- **Span ids** come from blocks of 4096 that each thread reserves from one shared counter. The
  first version took one id per span from that counter, which cost more than writing the event
  (Finding 4).
- **The control ring.** Watchdog, incident and lifecycle events go to a separate ring of 1024
  slots behind a mutex. These events are infrequent and every incident depends on them, so they
  are kept where a flood of app spans cannot evict them.

A snapshot reads every ring for a time window, keeps each event's ring and write position, and
sorts by timestamp. The write position identifies an event across snapshots, which the incident
merge relies on.

### The watchdog

The watchdog (`Watchdog.cpp`) runs on its own thread, `rnti.watchdog`, with one channel per
observed thread. A channel is a function that enqueues a callback on that thread:

| | JS thread | Main thread |
| --- | --- | --- |
| iOS | `CallInvoker::invokeAsync` | `dispatch_async` to the main queue |
| Android | `ReactContext.runOnJSQueueThread` | `Handler.post` on the main looper |

Every 100 ms a channel posts a probe with a sequence number. When the probe runs on the observed
thread it stamps its own time, thread id and that thread's CPU time into atomics, and publishes
the sequence number last. It does not wake the watchdog; the watchdog finds the answer the next
time it wakes. So the end of a stall is the moment the thread actually ran the probe, not the
moment the watchdog noticed.

One probe is outstanding per channel at a time. Each time the watchdog wakes, a channel is in one
of three situations:

1. **Answered.** The probe's queue delay is recorded as a `<name>.probe` span. If a stall was
   open, it ends at the answer's own timestamp. If no stall was open but the delay is over the
   threshold, the watchdog was late; see Finding 1.
2. **Unanswered for 200 ms.** A stall is declared. Its onset is the time the probe was enqueued,
   with the previous answer kept as a lower bound: the thread was fine at the last answer, and
   stuck by the time this probe should have run.
3. **Nothing outstanding, next probe due.** Post one, unless the thread looks idle.

**What the number is.** The watchdog measures how long a callback waited in a queue. It does not
measure CPU time, and it does not measure the blocking work directly. A block of length `D`
delays a probe by between `D − interval` and `D`, depending on when the probe happened to be
posted. With the defaults (100 ms interval, 200 ms threshold) a block on a busy thread is caught
from 300 ms, and may be caught from 200 ms.

**Skipping idle threads.** Probing wakes two threads ten times a second, which accounted for
nearly all of the library's idle cost (Finding 4). Before posting, the watchdog therefore reads
the observed thread's CPU clock. Reading another thread's CPU time needs a handle, which
the probe captures while it runs on that thread: the thread id on Android, where the kernel's
per-thread clock id is built from it, and the Mach thread port on iOS, read through
`thread_info`. If the thread has used no CPU since its last answer, the probe is skipped. A
thread is never left unprobed for more than 500 ms.

The probe stamps its CPU time slightly before it returns, so the thread always uses some CPU after
the stamp, and the watchdog allows 50 µs for it. The allowance creates a blind spot, which the
README documents: a thread that blocks within one interval of its last answer, having used less than
about 50 µs of CPU, is only caught at the next 500 ms check. A thread blocked in a sleep or on a
lock uses no CPU either, so it is found at that check, not sooner.

**Its own lateness.** The watchdog knows when it meant to wake. If it wakes more than 50 ms late
it records `watchdog.late_wake` with the delay. A late watchdog indicates that the process as a
whole was short of CPU, as opposed to one thread being blocked.

In the background nothing is probed. The thread sleeps on a condition variable until the app
returns to the foreground.

### From a stall to an incident

`IncidentController` is a small state machine: Disabled, Armed, Capturing, Cooldown, Suspended.

- **Armed → Capturing.** On the first stall the controller snapshots the last 5 s of every ring
  immediately; this snapshot is called the pin below. It is taken at detection and not at
  recovery because, during a long hang, the threads that are still running overwrite their own
  history, including the seconds before the stall.
- **While capturing,** other triggers join the same incident. The JS watchdog, the main watchdog
  and JS long tasks (`PerformanceObserver`, where the runtime supports the entry type) are separate
  trigger sources. A long task arrives with a real start and duration instead of a probe delay,
  so its onset is not marked approximate.
- **Capturing → Cooldown.** The incident closes one second after every trigger has recovered, or
  10 s after detection if one never does, or when the app goes to the background, or on `stop()`.
  The report records which.
- **The merge.** At close the controller takes a second snapshot of the whole window and merges
  it with the pin, dropping duplicates by (ring, write position). It also checks each ring for a
  hole: if the oldest position still in the second snapshot is past the newest position in the
  pin, the events in between were written and overwritten while the incident was open and appear
  in neither snapshot. That count is stored as `lostAfterPin`, with the time range it covers.
- **Cooldown** lasts 30 s. Triggers during it are counted but not captured, which bounds how many
  incidents one repeatedly stalling screen can write.

Analysis and writing happen on a writer thread, never on the stalled thread and never on the
watchdog. The incident is written to a temporary folder and renamed, so a reader never sees half
of one.

### How attributed time is computed

`Analysis.cpp` turns a merged snapshot into the numbers in `incident.json`.

**Spans first.** Begin and end records are paired by span id. An end with no begin gets a start at
the window edge and a `left_truncated` flag. A begin with no end is extended to the end of the
capture and flagged `incomplete`.

**Then, for each trigger,** take the stall interval, from onset to recovery (or to capture end if
it never recovered), and look at every span that overlaps it:

- on the stalled thread and synchronous: **direct containment**;
- anything else: **temporal association**, promoted to **explicit flow** only if it carries the
  same flow id as a contained span. A flow id is a value the app's code propagated explicitly;
  proximity in time never creates one.

Watchdog and incident events are not evidence, and neither are spans flagged as envelopes: a long
task or a run-loop busy interval is another observation of the stall, not work that could have
caused it.

**Then the arithmetic.** A contained span counts as certain unless one of its bounds was
reconstructed *and* there is a reason to doubt the reconstruction: its ring lost events (a hole
after the pin, skipped slots, or history overwritten inside the window), or it is still open
although the stall recovered. An open span during a hang that never recovered is consistent
with the work still running; an open span after recovery means its end record was lost.

```
attributed    = length of the union of certain spans, clipped to the stall
covered       = length of the union of certain and uncertain spans
uncertain     = covered − attributed
unattributed  = stall − covered
```

Taking the union means nested and overlapping spans are not counted twice, and the three numbers
add up to the stall by construction. The report keeps the 20 largest contained spans and the 10
largest associated ones, and ends with a list of `unknowns` in plain sentences: onset is
approximate, recovery was not observed, how many events a ring lost and when.

### Optional evidence

The mechanism above needs only spans. The following sources are opt-in, because each has a cost
or a side effect.

- **Fabric** (`fabric: true`): read-only commit and mount hooks.
- **TurboModules** (`turboModules: true`): React Native's perf logger, as spans per native call.
- **Hermes sampling sessions**: bounded, started from code or with `rnti record`, merged into an
  incident offline by `rnti merge`.
- **`jsStacks: true`**: the Hermes sampler stays on in the foreground and is restarted every 30 s
  so its buffer stays bounded. The samples around a stall are saved with the incident in
  `js-stacks/`, so the merge needs no session.
- **Frames.** On Android 8.0+, `FrameMetrics` for every frame the window drew, on an
  `rnti.frames` track. On iOS, main run loop busy intervals of 32 ms or more.
- **CPU per thread** for a sampling session, and on Android voluntary and involuntary context
  switches from `/proc/self/task/<tid>/status`. iOS has no per-thread count.

### Getting incidents off the device

Until 0.5.0 incidents could only be copied over a cable, with `rnti pull` through adb, `simctl`
or `devicectl`. That excludes a tester's phone, so since 0.5.0 `start({ upload: { url, headers } })`
sends each saved incident to a destination the app chooses.

- The archive is a `.tar.gz` written by the core itself (ustar and zlib, with a fixed gzip header
  so the bytes do not depend on time or host). Entries sit under the incident's folder name.
- It is sent as one `PUT` from a native background thread, after the incident is on disk.
  Nothing is sent during a stall.
- A marker in a sibling folder records what was sent. A network error or a 5xx leaves the
  incident for the next `start()`. A 4xx other than 408 and 429, or an archive over 5 MB, is
  skipped for good.
- `rnti pull --from <dir>` unpacks a folder of archives into the layout a device pull writes. It
  refuses entries that would land outside one incident folder, stops inflating at 256 MB, and
  never overwrites a local copy that differs.

The library still ships no backend: the URL is the app's own endpoint or a bucket that accepts a
`PUT`.

## How it was tested

- **Core:** 31 C++ tests with real threads (rings, watchdog timing, lifecycle, attribution, loss,
  thread CPU, the archive writer), run plain and under AddressSanitizer and ThreadSanitizer.
  Several are regression tests for the bugs described below; they hold a thread asleep or flood a
  ring to reproduce the failing order deterministically.
- **CLI:** 39 tests (`pull`, `record`, `merge`, `top`, source maps).
- **JS API:** 14 Jest tests against a mocked native module.
- **Scenarios** in the example app, driven by deep links so each run is the same: a 300 ms JS
  loop, a 250 ms main-thread block, a synchronous native call, async native work (which must
  *not* stall), the app backgrounded mid-hang, cold start, and a heavy screen with about 6,000
  views. Run on the S21 and on the simulators.
- **Overhead:** an external harness over adb (CPU ticks, RSS and PSS, frame stats) with randomized
  order, paired comparisons and bootstrap confidence intervals.

## Finding 1: detection is the easy part, but "easy" hid two bugs

Stalls were detected on both threads in every scripted scenario, and async native work correctly
produced no incident. Two cases needed fixes. In both, the watchdog lacked information about its
own state rather than about the observed thread.

- **A stall before the first answer.** At cold start no probe has been answered yet, so the
  watchdog did not know which thread a channel belonged to, and the report attributed nothing.
  The JS thread is now registered up front and used as a hint until the first answer names it.
- **A late watchdog.** If the watchdog thread itself woke late (CPU contention, a little core),
  it could find a probe that had *already* been answered, after 300 ms. It recorded the delay
  and opened no incident. An external review reproduced this from the state machine alone:
  enqueue at 100 ms, answer at 400 ms, watchdog wakes at 450 ms. An answered probe over the
  threshold now opens and closes an incident, and the report marks it "detected only after
  recovery", which also tells the reader that nothing was captured while the stall was ongoing.
  A regression test holds the watchdog asleep to force the order.

The original design considered only the observed thread being slow. The second case shows that
the detector's own scheduling delay has to be modelled as well.

**What the duration means.** The reported stall is the delay of one probe, which is a lower bound
on the blocking work, as described above. Two real cases from the S21 show the size of the gap:

- **Main-thread block.** A 299.8 ms block, measured by its own span, was reported as 250.4 ms.
  The block began 0.1 ms after a probe was answered, and the next probe (the example app uses a
  50 ms interval) was posted 50 ms into it. The true stall lies between the reported delay and
  the time since the previous answer, here 250.4 to 300.7 ms, and the report carries both ends.
- **JS loop.** For the 300 ms loop the report said 300.7 ms. The loop itself ran 300.1 ms, since
  it overshoots a millisecond deadline, plus 0.6 ms of other JS in the same task.

## Finding 2: attribution needs relations, not overlap

The three relations and the attributed / uncertain / unattributed split described earlier
replaced an earlier design, which selected spans that overlapped the stall. Two bugs showed that
overlap is not sufficient.

1. **Async spans counted as containment.** Navigation was tracked with begin/end spans. A
   navigation span stays open across a render, and it was reported as *containing* a 294 ms JS
   stall. An async span covers waiting, however: other work runs inside it, and the span does
   not identify that work. Async spans are now only ever temporal associations, and the 294 ms
   figure was an artifact of the bug.
2. **A lost end looked like "still running".** If a thread wrote enough events after a span ended,
   the end record could be overwritten between the pin and the final snapshot. The span then looked
   open until the capture ended and was reported as containing the whole stall. In the review's
   reproduction, work that overlapped 20 units of a 50-unit stall was credited with all 50.
   `lostAfterPin` and the **uncertain** bucket were added for this case. A span with a reconstructed
   bound on a ring that lost events no longer reduces unattributed time; it is reported separately,
   with how many events were lost and when.

In both cases the incorrect report attributed more of the stall than the correct one, and nothing
in it indicated an error. Over-attribution is therefore the failure mode the tests target: each
of these bugs has a test that fails if the report attributes time the events do not support.

### Results with the fixed build (S21, release)

| Scenario | Stall | Attributed | What the report says |
| --- | --- | --- | --- |
| JS busy loop | 301 ms (JS) | 300 ms | `demo.parseLargeJson`, direct containment |
| Main-thread block (299.8 ms) | 250.4 ms probe delay (main) | 249.6 ms | `debug.mainThreadBlock`, direct containment; block began 50 ms before the probe |
| Heavy screen | 235 ms (JS) | 16 ms | only `fabric.commit_and_layout`; navigation is temporal; ~220 ms unattributed |
| Heavy screen | 701 ms (main) | 0 ms | nothing instrumented ran there; fully unattributed |

The first two rows show that the report is correct under known conditions. The last two show
its behaviour on a realistic workload: it attributes very little of the stall, and reports the
remainder as unattributed.

### What the unattributed time was (Hermes samples)

To identify the unattributed time, the heavy screen was rerun three times with a Hermes sampling
session around it (S21, release, provenance verified). JS stalls were 218, 230
and 226 ms, with 15 to 16 ms attributed to `fabric.commit_and_layout` each time. Of the 65
samples (about 95 Hz) outside instrumented spans:

- 52% `[HostFunction] createNode`: Fabric creating shadow nodes, called from React's render phase;
- 26% React render JS (`beginWork`, fiber creation, hooks, a few young-generation GCs);
- 17% `[HostFunction] completeRoot`: React's commit handing the tree to Fabric;
- the rest `appendChild` and a Hermes builtin.

The order was the same in every run: render and `createNode` for the first ~170 ms, then
`completeRoot` until the stall ended, with the Fabric span inside that commit phase. So the
unattributed ~210 ms was React rendering 6,000 views, mostly creating their shadow nodes, and not
navigation, to which the overlap-based design had attributed it.

This result has three limits:

- 22 to 24 samples per stall give shares to roughly ±10 points and can miss a phase under ~20 ms.
- Native time inside `createNode` is not broken down.
- Samples cover the JS thread only, so the 626 to 666 ms main-thread stalls in these runs stay
  unattributed.

## Finding 3: React Native internals limit what can be seen

For each adapter, a property of React Native's internals bounds what the adapter can claim.

- **Fabric.** Commit hooks fire before Yoga layout, and the did-commit callback after it, so the
  measurable span is "commit + layout" and is named that. The mount hook reports *that* mounting
  happened, not how long it took. The 701 ms main-thread stall above is very likely native view
  mounting, but that is an inference; it was not measured.
- **TurboModules: one slot.** React Native has a single global perf-logger slot. Installing a
  logger replaces whatever another SDK installed, which is why the adapter is opt-in. Async
  dispatch and execution cannot be linked, because they share no id.
- **TurboModules: a dangling name on iOS.** Recording labels exposed what looks like a React
  Native bug. Async execution blocks capture a C-string method name that can be freed before the
  block runs, which produced garbage labels such as `KeyboardObserver.\x1c\xfds…`. Android copies
  the string. The adapter drops that name on iOS, and the JSON writer now rejects invalid UTF-8.
- **Android `void` methods** in TurboModules run asynchronously, so a timing call that returned
  `void` would record on the wrong thread. The module's timing methods return a value to stay
  synchronous on JS.
- **Hermes samples.**
  - *Clock.* Samples used the same monotonic clock as the recorder in every configuration tested
    (iOS 26/27 simulators, Android 15 on the S21, RN 0.88.1), so no translation was needed. That
    is an observation, not a guarantee for other platforms or Hermes versions. The clock anchors
    saved with each session are there to check it.
  - *Rate.* iOS samples at about 650 Hz. Android's API has no rate parameter and gives about
    100 Hz.
  - *Accuracy.* A known 300 ms span was reconstructed from samples as 299.1 ms (iOS) and
    298.3 ms (S21), with edges off by up to about one sampling period.
  - *Last sample.* An earlier merge rule extended the last sample by up to ten periods, adding
    time that was not observed. The rule was corrected.
- **React render timings** are not available in standard production builds. The tool reports that
  capability as unavailable instead of approximating it.

## Finding 4: overhead

The cost of recording an event is small. The idle cost of the library comes from the always-on
watchdog.

### Per event (microbenchmark)

- About 7 ns on an Apple M4 Pro; 32 to 48 ns on the S21's prime core; about 211 ns on a little
  core. A disabled recorder costs 5 to 8 ns per call on the S21.
- An early version took a span id from one shared atomic counter per event. That counter sat on
  the same cache line as the "enabled" flag every event reads, so each new span on one core
  invalidated that line on the others. With 4 threads that cost about 195 ns per event.
  Per-thread id blocks brought it to about 7.6 ns.

### Whole app, idle (S21)

All modes use the same APK. The baseline `none` never starts the recorder; it is not a build
without the library.

- **Inspector calls made, recorder off:** +0.4 ms/s CPU [−0.4, +1.5], not distinguishable from
  zero.
- **Recorder on, probing every 100 ms:** +20 to 26 ms/s across runs, about 2 to 2.6% of one core.
- **Memory:** RSS +1.0 to 1.5 MB, which is the rings.
- **Hermes sampling session:** +110 ms/s while active.

To locate the source of the 20 to 26 ms/s, a `record` mode was added to the benchmark: the same
recorder configuration, but with probes only once an hour. It cost +0.7 ms/s [−1.4, +2.4] against
`none`. In the same run, `core` (probing every 100 ms) cost +26.5 ms/s [+14.9, +32.3] (4 paired
reps). So the idle cost comes from the watchdog waking two threads ten times a second, not from
recording.

This result motivated skipping idle threads:

- **Adaptive probing (#52):** idle cost against `none` is **+6.0 ms/s [+4.1, +7.5]** (8 paired
  reps), down from about +17 ms/s in the same setup just before. JS was probed about 2.7 times a
  second instead of 10. Stalls started after 10 s of idle were still caught, with onset late by
  at most one 50 ms interval.
- Android's main thread never goes idle, because React Native registers a per-vsync callback, so
  its probes are not skipped. These probes account for most of the remaining cost.
- **`jsStacks: true` (#41):** +61 ms/s [+53, +66] at idle, about 6% of one core (5 reps). The
  sampler keeps the JS thread busy, so JS probes are not skipped either. No measurable change
  while active.
- **Frame timings (#53):** about 6 ms/s on the `rnti.frames` thread while drawing about 73 frames
  a second, and nothing while no frame is drawn.

The original plan set a target of under 1% overhead. With the default options the target is met
at idle (6 ms/s is 0.6% of one core); with `jsStacks: true` it is not.

### Whole app, busy (locked 120 Hz): unresolved

The baseline does identical work in every mode (same loop, same native calls per frame; checked
at 1198 calls/s). But the phone moved between about 1170 ms/s at 120 fps and about 1450 to
1620 ms/s at 97 to 106 fps as it warmed from 31 to 34 °C, in every mode including `none`. That
swing is ten times any plausible difference from the library. Runs that landed in the same state
differed by 4 to 19 ms/s (≤1.3%), but four reps cannot establish that. Resolving it needs
cool-downs, logged CPU frequency and thermal state, and more reps.

## What the tool cannot tell you

- Why uninstrumented code was slow. Unattributed time is a real output, not a failure.
- Native mounting duration, React render duration, or system scheduling. There is no system
  trace.
- Causality across threads, unless the code passes an id.
- Anything after the process dies. The history lives in memory until an incident is written, so
  a crash or an OS kill loses it
  ([#31](https://github.com/abboskhon-dev/react-native-thread-inspector/issues/31)).
- Which function a busy native thread was in. Per-thread CPU says which thread
  ([#14](https://github.com/abboskhon-dev/react-native-thread-inspector/issues/14)).

## Threats to validity

- One Android device, one React Native version, and simulators rather than iPhones for iOS. A
  simulator runs on a Mac CPU: the heavy screen that stalled the S21 did not stall there at all.
- Scripted stalls are synthetic. The heavy screen is the only realistic workload, and every
  incident in the repo comes from the example app
  ([#50](https://github.com/abboskhon-dev/react-native-thread-inspector/issues/50)).
- Watchdog durations are probe delays, so they are lower bounds, and a stall's start is only
  bracketed.
- The Hermes reconstruction check used sessions recorded before provenance checks existed, so it
  was merged with checks disabled.
- Perfetto flagged overlapping trigger slices on one track in the S21 trace. Each trigger source
  now has its own track, and the re-imported trace shows no import errors.
- The overhead baseline is a no-span mode of the same APK, not an app without the library.
- Overhead runs are small (4 to 8 paired reps) on one phone, and the busy-app result is
  inconclusive because of the device's performance-state changes.
- Uploads were checked against a local server only: an iOS simulator release build and an Android
  emulator debug build. Not checked: an Android release build at runtime, a physical device, real
  storage such as a presigned S3 `PUT`, or archives near the 5 MB cap. On the emulator one retry
  arrived on the second relaunch instead of the first; the cause was not found.

## Open questions

- Can Android's main thread be treated as idle between frames (an `ALooper`-based check), so its
  probes are skipped too?
- Can Android's `ProfilingManager` be triggered from an incident, to get real scheduling data for
  the same window?
- Does the iOS method-name issue reproduce on current React Native `main`, and should it be
  reported upstream?
- Does any of this hold on a physical iPhone (#49)?
- Would a team act on these files? Uploads remove the need for a cable, but no stall outside the
  example app has been diagnosed with an incident yet (#50).

## Reproducing

```sh
yarn && yarn test                       # core, CLI and JS API tests
yarn example android                     # run the scenarios from the example app
npx rnti pull android <app-id>           # copy saved incidents into rnti-data/
npx rnti merge <incident-dir> [<session-dir>]
```

Benchmark harness and raw results: `benchmarks/`.
