// Map screen: shows every member as a marker, the current user's trail as a
// polyline, a member list, a small analytics panel, and the connection-state
// badge. It owns the ReconnectingClient and the location watcher for its
// lifetime, and feeds the connection's offline buffer with each GPS fix.

import { useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, Pressable } from 'react-native';
import MapView, { Marker, Polyline, type Region } from 'react-native-maps';
import { ReconnectingClient, type ConnectionState, type SocketLike } from '../lib/connection';
import type {
  AnalyticsData,
  PresenceMember,
  ServerFrame,
} from '../lib/protocol';
import { startWatching, ensurePermission, LocationPermissionDeniedError } from '../location';
import type { LocationFix } from '../location';
import type { Session } from '../api';
import {
  WS_BASE,
  ANALYTICS_INTERVAL_MS,
  ANALYTICS_WINDOW,
  STALENESS_TICK_MS,
} from '../config';

interface Props {
  session: Session;
  groupId: string;
  // Surface a permanent failure (expired session / denied permission) to App so
  // it can route back to the JoinScreen with a message.
  onFatal: (message: string) => void;
}

interface LatLng {
  lat: number;
  lng: number;
}

// Color per connection state for the badge.
const STATE_COLOR: Record<ConnectionState, string> = {
  connected: '#2e7d32',
  connecting: '#ed6c02',
  stale: '#ed6c02',
  offline: '#c62828',
};

export function MapScreen({ session, groupId, onFatal }: Props) {
  const [connState, setConnState] = useState<ConnectionState>('connecting');
  const [members, setMembers] = useState<PresenceMember[]>([]);
  // Latest position per userId (including ourselves once we get a broadcast).
  const [positions, setPositions] = useState<Record<string, LatLng>>({});
  // Our own trail, accumulated locally from each GPS fix for a smooth polyline.
  const [trail, setTrail] = useState<LatLng[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsData | null>(null);

  // The connection lives for the whole screen; keep it in a ref so re-renders
  // never recreate the socket.
  const clientRef = useRef<ReconnectingClient | null>(null);

  // Set up the connection, location stream, and periodic timers once on mount.
  useEffect(() => {
    let watcherStop: (() => void) | null = null;
    let disposed = false;

    const client = new ReconnectingClient({
      url: WS_BASE,
      token: session.token,
      // React Native provides a global WebSocket whose event-handler properties
      // (onopen/onclose/onmessage/onerror) match SocketLike, so this cast is safe.
      createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      onState: (s) => setConnState(s),
      onFrame: handleFrame,
      onPermanentFailure: (reason) => onFatal(reason),
    });
    clientRef.current = client;
    client.joinGroup(groupId);
    client.connect();

    // Start GPS. Permission denial is permanent: bubble it up to App.
    (async () => {
      try {
        await ensurePermission();
        if (disposed) return;
        const watcher = await startWatching((fix: LocationFix) => {
          // Pipe each fix into the connection. When offline this buffers and is
          // reconciled on reconnect; the connection handles that for us.
          clientRef.current?.sendLocation({ type: 'location', groupId, ...fix });
          // Draw our own trail immediately for responsive feedback.
          setTrail((prev) => [...prev, { lat: fix.lat, lng: fix.lng }]);
          setPositions((prev) => ({ ...prev, [session.userId]: { lat: fix.lat, lng: fix.lng } }));
        });
        watcherStop = watcher.stop;
      } catch (err) {
        if (err instanceof LocationPermissionDeniedError) {
          onFatal('Location permission denied. Enable it in Settings to share your position.');
        } else {
          onFatal(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    // Periodically ask the server to recompute analytics.
    const analyticsTimer = setInterval(() => {
      clientRef.current?.requestAnalytics(ANALYTICS_WINDOW);
    }, ANALYTICS_INTERVAL_MS);

    // Periodically re-check staleness (connected but silent -> stale badge).
    const staleTimer = setInterval(() => {
      clientRef.current?.tickStaleness();
    }, STALENESS_TICK_MS);

    return () => {
      disposed = true;
      clearInterval(analyticsTimer);
      clearInterval(staleTimer);
      watcherStop?.();
      client.dispose();
      clientRef.current = null;
    };
    // Mount-only: session/groupId are fixed for this screen instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleFrame(frame: ServerFrame) {
    switch (frame.type) {
      case 'presence':
        setMembers(frame.members);
        break;
      case 'location':
        // Another member moved (or our own echo). Update their marker position.
        setPositions((prev) => ({
          ...prev,
          [frame.userId]: { lat: frame.lat, lng: frame.lng },
        }));
        break;
      case 'analytics':
        setAnalytics(frame.data);
        break;
      // welcome / error are handled inside the connection; nothing to render.
      default:
        break;
    }
  }

  const displayNameFor = useMemo(() => {
    const map = new Map(members.map((m) => [m.userId, m.displayName]));
    return (userId: string) => map.get(userId) ?? userId.slice(0, 8);
  }, [members]);

  // Center the map on our latest position, falling back to any known position.
  // initialRegion only takes effect on first render of the map, so we just need
  // the first non-empty value; recomputing as positions update is harmless.
  const haveAnyPosition = Object.keys(positions).length > 0;
  const initialRegion: Region | undefined = useMemo(() => {
    const me = positions[session.userId];
    const anyPos = me ?? Object.values(positions)[0];
    if (!anyPos) return undefined;
    return {
      latitude: anyPos.lat,
      longitude: anyPos.lng,
      latitudeDelta: 0.02,
      longitudeDelta: 0.02,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [haveAnyPosition]);

  // Analytics: pull out our own distance/speed and the nearest other member.
  const ownDistance = analytics?.distances.find((d) => d.userId === session.userId)?.meters;
  const ownSpeed = analytics?.speeds.find((s) => s.userId === session.userId);
  const nearest = useMemo(() => findNearest(analytics, session.userId), [analytics, session.userId]);

  return (
    <View style={styles.container}>
      <MapView style={styles.map} initialRegion={initialRegion} showsUserLocation>
        {Object.entries(positions).map(([userId, pos]) => (
          <Marker
            key={userId}
            coordinate={{ latitude: pos.lat, longitude: pos.lng }}
            title={displayNameFor(userId)}
            pinColor={userId === session.userId ? '#2d6cdf' : '#c0392b'}
          />
        ))}
        {trail.length >= 2 ? (
          <Polyline
            coordinates={trail.map((p) => ({ latitude: p.lat, longitude: p.lng }))}
            strokeColor="#2d6cdf"
            strokeWidth={4}
          />
        ) : null}
      </MapView>

      {/* Connection-state badge (top-left overlay). */}
      <View style={[styles.badge, { backgroundColor: STATE_COLOR[connState] }]}>
        <Text style={styles.badgeText}>{badgeLabel(connState, clientRef.current?.getBufferedCount() ?? 0)}</Text>
      </View>

      {/* Bottom sheet: analytics summary + member list. */}
      <View style={styles.sheet}>
        <View style={styles.analyticsRow}>
          <Metric label="Your distance" value={ownDistance != null ? `${ownDistance.toFixed(0)} m` : '–'} />
          <Metric label="Avg speed" value={ownSpeed ? `${ownSpeed.avgSpeedMps.toFixed(1)} m/s` : '–'} />
          <Metric label="Max speed" value={ownSpeed ? `${ownSpeed.maxSpeedMps.toFixed(1)} m/s` : '–'} />
        </View>
        <Text style={styles.nearest}>
          {nearest
            ? `Nearest: ${displayNameFor(nearest.userId)} (${nearest.meters.toFixed(0)} m)`
            : 'Nearest: –'}
        </Text>

        <Text style={styles.membersTitle}>Members ({members.length})</Text>
        <ScrollView style={styles.memberList}>
          {members.map((m) => (
            <View key={m.userId} style={styles.memberRow}>
              <View
                style={[styles.dot, { backgroundColor: m.online ? '#2e7d32' : '#999' }]}
              />
              <Text style={styles.memberName}>
                {m.displayName}
                {m.userId === session.userId ? ' (you)' : ''}
              </Text>
            </View>
          ))}
          {members.length === 0 ? <Text style={styles.empty}>Waiting for presence…</Text> : null}
        </ScrollView>
      </View>
    </View>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.metric}>
      <Text style={styles.metricValue}>{value}</Text>
      <Text style={styles.metricLabel}>{label}</Text>
    </View>
  );
}

// Find the closest other member to `me` from the pairwise distances.
function findNearest(
  analytics: AnalyticsData | null,
  me: string,
): { userId: string; meters: number } | null {
  if (!analytics) return null;
  let best: { userId: string; meters: number } | null = null;
  for (const p of analytics.pairwise) {
    if (p.u1 !== me && p.u2 !== me) continue;
    const other = p.u1 === me ? p.u2 : p.u1;
    if (!best || p.meters < best.meters) best = { userId: other, meters: p.meters };
  }
  return best;
}

function badgeLabel(state: ConnectionState, buffered: number): string {
  switch (state) {
    case 'connected':
      return 'Connected';
    case 'connecting':
      return 'Connecting…';
    case 'stale':
      return buffered > 0 ? `Stale · ${buffered} buffered` : 'Stale';
    case 'offline':
      return buffered > 0 ? `Offline · ${buffered} buffered` : 'Offline';
  }
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  map: { flex: 1 },
  badge: {
    position: 'absolute',
    top: 52,
    left: 16,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 14,
  },
  badgeText: { color: '#fff', fontWeight: '600', fontSize: 13 },
  sheet: {
    backgroundColor: '#fff',
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 20,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    maxHeight: 280,
  },
  analyticsRow: { flexDirection: 'row', justifyContent: 'space-between' },
  metric: { alignItems: 'center', flex: 1 },
  metricValue: { fontSize: 18, fontWeight: '700', color: '#111' },
  metricLabel: { fontSize: 11, color: '#777', marginTop: 2 },
  nearest: { textAlign: 'center', marginTop: 8, color: '#444', fontSize: 13 },
  membersTitle: { fontSize: 13, fontWeight: '600', color: '#333', marginTop: 14, marginBottom: 6 },
  memberList: { maxHeight: 120 },
  memberRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 4 },
  dot: { width: 10, height: 10, borderRadius: 5, marginRight: 8 },
  memberName: { fontSize: 15, color: '#222' },
  empty: { color: '#999', fontStyle: 'italic' },
});
