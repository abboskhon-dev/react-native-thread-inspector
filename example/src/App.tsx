import { useEffect, useMemo, useState } from 'react';
import {
  createNavigationContainerRef,
  NavigationContainer,
} from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import {
  Animated,
  Easing,
  Linking,
  Platform,
  Pressable,
  Settings,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as TI from 'react-native-thread-inspector';

import { BenchScreen, parseBenchUrl, type BenchConfig } from './bench';

let capabilities: TI.Capabilities = {};
let uploadUrl: string | undefined =
  Platform.OS === 'ios' ? Settings.get('rntiUploadUrl') : undefined;
const startDemo = () => {
  capabilities = TI.start({
    historyMs: 5_000,
    incidentThresholdMs: { js: 200, main: 200 },
    probeIntervalMs: 50,
    tailAfterRecoveryMs: 500,
    cooldownMs: 1_500,
    turboModules: true,
    fabric: true,
    remoteSampling: true,
    jsStacks: true,
    // iOS launch argument -rntiUploadUrl <url>, or ?upload=<url> on a scenario link
    upload: uploadUrl ? { url: uploadUrl } : undefined,
  });
};

type Routes = { Home: undefined; Feed: undefined; Grid: undefined };
const navigationRef = createNavigationContainerRef<Routes>();
const Stack = createNativeStackNavigator<Routes>();

function busyLoop(ms: number) {
  const end = Date.now() + ms;
  let x = 0;
  while (Date.now() < end) x += Math.sqrt(x + 1);
  return x;
}

// Native-driven, so its frames run on the main thread and a main block drops them.
const spin = new Animated.Value(0);

const scenarios: {
  id: string;
  title: string;
  run: () => void | Promise<void>;
}[] = [
  {
    id: 'js-busy',
    title: '1. JS computation (300 ms)',
    run: () => {
      TI.measureSync('demo.parseLargeJson', () => busyLoop(300));
    },
  },
  {
    id: 'native-sync',
    title: '2. Sync native call blocks JS (300 ms)',
    run: () => {
      TI.measureSync('demo.storageRead', () =>
        TI.debug.simulateNativeBlock(300)
      );
    },
  },
  {
    id: 'native-async',
    title: '3. Async native work, JS responsive (300 ms)',
    run: async () => {
      const flow = TI.newFlow();
      const span = TI.begin('demo.asyncRequest', flow);
      await TI.debug.simulateAsyncNativeWork(300, flow);
      TI.end(span);
    },
  },
  {
    id: 'js-hang',
    title: '5. Long JS hang (3 s)',
    run: () => {
      TI.measureSync('demo.longHang', () => busyLoop(3_000));
    },
  },
  {
    id: 'nav-heavy',
    title: '6. Navigate to a heavy screen (400 ms render)',
    run: () => {
      if (navigationRef.isReady()) navigationRef.navigate('Feed');
    },
  },
  {
    id: 'sampled-js-busy',
    title: '7. JS computation with Hermes sampling',
    run: async () => {
      TI.sampling.start(1000);
      await new Promise<void>((r) => setTimeout(() => r(), 200));
      TI.measureSync('demo.sampledParse', () => busyLoop(300));
      await new Promise<void>((r) => setTimeout(() => r(), 1500));
      const res = TI.sampling.stop();
      TI.mark(`sampling.${res.status}`);
    },
  },
  {
    id: 'big-tree',
    title: '8. Navigate to a 6000-view screen (Fabric commit)',
    run: () => {
      if (navigationRef.isReady()) navigationRef.navigate('Grid');
    },
  },
  {
    id: 'sampled-big-tree',
    title: '10. 6000-view screen with Hermes sampling',
    run: async () => {
      TI.sampling.start(1000);
      await new Promise<void>((r) => setTimeout(() => r(), 200));
      if (navigationRef.isReady()) navigationRef.navigate('Grid');
      await new Promise<void>((r) => setTimeout(() => r(), 2500));
      const res = TI.sampling.stop();
      TI.mark(`sampling.${res.status}`);
    },
  },
  {
    id: 'clear-data',
    title: '9. Delete all incidents and sessions',
    run: () => TI.mark(`cleared.${TI.clearData()}`),
  },
  {
    id: 'main-block',
    title: '4. Main thread busy (300 ms)',
    run: () => TI.debug.simulateMainThreadBlock(300),
  },
  {
    id: 'main-block-animating',
    title: '11. Main thread busy during an animation',
    run: async () => {
      const loop = Animated.loop(
        Animated.timing(spin, {
          toValue: 1,
          duration: 1000,
          easing: Easing.linear,
          useNativeDriver: true,
        })
      );
      loop.start();
      await new Promise<void>((r) => setTimeout(() => r(), 500));
      TI.debug.simulateMainThreadBlock(300);
      await new Promise<void>((r) => setTimeout(() => r(), 1500));
      loop.stop();
    },
  },
];

type Summary = { path: string; text: string };

function summarize(path: string): Summary {
  try {
    const { report } = TI.readIncident(path);
    const screen = report.screen?.at_detection ?? 'no screen';
    const lines: string[] = [
      `#${report.id} · ${report.window.end_reason} · ${screen}`,
    ];
    report.triggers.forEach((t, i) => {
      const dur =
        t.duration_ns == null
          ? 'unrecovered'
          : `${Math.round(t.duration_ns / 1e6)} ms`;
      lines.push(`${t.source} on ${t.thread_name || `tid ${t.tid}`}: ${dur}`);
      const a = report.analysis[i];
      if (!a) return;
      for (const f of a.findings.slice(0, 3)) {
        lines.push(
          `  ${f.relation}: ${f.label} [${f.thread_name || f.tid}] ${Math.round(f.overlap_ns / 1e6)} ms`
        );
      }
      lines.push(`  unattributed: ${Math.round(a.unattributed_ns / 1e6)} ms`);
    });
    return { path, text: lines.join('\n') };
  } catch (e) {
    return { path, text: `unreadable: ${String(e)}` };
  }
}

function HomeScreen() {
  const [incidents, setIncidents] = useState<Summary[]>([]);
  const [status, setStatus] = useState('idle');

  useEffect(() => {
    // Lets scripts drive scenarios: rntiexample://scenario/<id>[?delay=<ms>][&upload=<url>]
    const delayed: ReturnType<typeof setTimeout>[] = [];
    const run = (url?: string | null) => {
      const id = url?.match(/scenario\/([\w-]+)/)?.[1];
      const delay = Number(url?.match(/[?&]delay=(\d+)/)?.[1] ?? 0);
      const upload = url?.match(/[?&]upload=([^&]+)/)?.[1];
      if (upload) {
        uploadUrl = decodeURIComponent(upload);
        startDemo();
      }
      const scenario = scenarios.find((s) => s.id === id);
      if (scenario) delayed.push(setTimeout(() => scenario.run(), delay));
    };
    Linking.getInitialURL().then(run);
    // iOS launch argument: -rntiScenario <id>
    const launchScenario =
      Platform.OS === 'ios' ? Settings.get('rntiScenario') : null;
    const timer = launchScenario
      ? setTimeout(() => run(`scenario/${launchScenario}`), 1500)
      : undefined;
    const sub = Linking.addEventListener('url', (e) => run(e.url));
    return () => {
      sub.remove();
      clearTimeout(timer);
      delayed.forEach(clearTimeout);
    };
  }, []);

  useEffect(() => {
    const refresh = () =>
      setIncidents(TI.listIncidents().slice(0, 6).map(summarize));
    refresh();
    return TI.onIncidentSaved((e) => {
      setStatus(`saved incident ${e.id}`);
      refresh();
    });
  }, []);

  return (
    <SafeAreaView style={styles.root}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.h1}>Thread Inspector</Text>
        <Animated.View
          style={[
            styles.spinner,
            {
              transform: [
                {
                  rotate: spin.interpolate({
                    inputRange: [0, 1],
                    outputRange: ['0deg', '360deg'],
                  }),
                },
              ],
            },
          ]}
        />
        <Text style={styles.small} testID="status">
          {status}
        </Text>
        {scenarios.map((s) => (
          <Pressable
            key={s.id}
            testID={s.id}
            accessibilityLabel={s.id}
            style={styles.button}
            onPress={async () => {
              setStatus(`running ${s.id}`);
              await s.run();
              setStatus(`ran ${s.id}`);
            }}
          >
            <Text style={styles.buttonText}>{s.title}</Text>
          </Pressable>
        ))}
        <Text style={styles.h2}>Incidents</Text>
        {incidents.map((i) => (
          <View key={i.path} style={styles.card}>
            <Text style={styles.mono}>{i.text}</Text>
          </View>
        ))}
        <Text style={styles.h2}>Capabilities</Text>
        <Text style={styles.mono}>
          {Object.entries(capabilities)
            .map(
              ([k, v]: [string, any]) =>
                `${k}: ${v.status ?? v}${v.reason ? ` (${v.reason})` : ''}`
            )
            .join('\n')}
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff' },
  content: { padding: 16, paddingTop: 48 },
  h1: { fontSize: 22, fontWeight: '700', color: '#111' },
  h2: {
    fontSize: 16,
    fontWeight: '600',
    marginTop: 20,
    marginBottom: 8,
    color: '#111',
  },
  small: { fontSize: 12, color: '#555', marginBottom: 12 },
  button: {
    backgroundColor: '#1f4fd1',
    padding: 14,
    borderRadius: 8,
    marginBottom: 10,
  },
  buttonText: { color: '#fff', fontWeight: '600' },
  card: {
    backgroundColor: '#f2f3f5',
    padding: 10,
    borderRadius: 6,
    marginBottom: 8,
  },
  spinner: { width: 24, height: 24, backgroundColor: '#1f4fd1' },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: { width: 4, height: 4, margin: 1, backgroundColor: '#9ab' },
  cellAlt: { backgroundColor: '#456' },
  mono: { fontFamily: 'monospace', fontSize: 11, color: '#222' },
});

function FeedScreen() {
  // Stands in for an expensive first render: no explicit span, only the navigation instrumentation.
  const rows = useMemo(() => {
    busyLoop(400);
    return Array.from({ length: 20 }, (_, i) => `row ${i}`);
  }, []);
  return (
    <ScrollView contentContainerStyle={styles.content}>
      {rows.map((r) => (
        <Text key={r} style={styles.mono}>
          {r}
        </Text>
      ))}
    </ScrollView>
  );
}

function GridScreen() {
  // No busy loop: the cost is React render plus a large Fabric commit and layout.
  return (
    <TI.ObservedCommit name="Grid">
      <View style={styles.grid}>
        {Array.from({ length: 6000 }, (_, i) => (
          <View key={i} style={[styles.cell, i % 7 === 0 && styles.cellAlt]} />
        ))}
      </View>
    </TI.ObservedCommit>
  );
}

export default function App() {
  // Bench launches decide the recorder mode, so start waits for the launch URL.
  const [bench, setBench] = useState<BenchConfig | null | undefined>();
  useEffect(() => {
    Linking.getInitialURL().then((url) => {
      const cfg = parseBenchUrl(url);
      if (!cfg) startDemo();
      setBench(cfg);
    });
  }, []);
  if (bench === undefined) return null;
  if (bench) return <BenchScreen config={bench} />;
  return (
    <NavigationContainer
      ref={navigationRef}
      onReady={() => TI.trackNavigation(navigationRef)}
    >
      <Stack.Navigator>
        <Stack.Screen
          name="Home"
          component={HomeScreen}
          options={{ headerShown: false }}
        />
        <Stack.Screen name="Feed" component={FeedScreen} />
        <Stack.Screen name="Grid" component={GridScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
