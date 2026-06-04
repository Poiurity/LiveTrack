// App entry. Holds the top-level state and switches between JoinScreen and
// MapScreen with plain useState (no navigation library: the app has two screens).
// A fatal failure from the map (expired session / denied permission) drops us
// back to Join with a message, which is the permanent-failure UX from the
// failure taxonomy.

import { useState } from 'react';
import { SafeAreaView, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { JoinScreen } from './src/screens/JoinScreen';
import { MapScreen } from './src/screens/MapScreen';
import type { Session } from './src/api';

interface ActiveSession {
  session: Session;
  groupId: string;
}

export default function App() {
  const [active, setActive] = useState<ActiveSession | null>(null);
  // Message shown on the JoinScreen after a permanent failure (e.g. expired).
  const [notice, setNotice] = useState<string | null>(null);

  function handleConnected(session: Session, groupId: string) {
    setNotice(null);
    setActive({ session, groupId });
  }

  function handleFatal(message: string) {
    // Tear down the map and return to Join. The user must act (re-auth or grant
    // permission) before reconnecting; we do not silently retry a permanent fail.
    setNotice(message);
    setActive(null);
  }

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style="dark" />
      {active ? (
        <MapScreen
          session={active.session}
          groupId={active.groupId}
          onFatal={handleFatal}
        />
      ) : (
        <View style={styles.flex}>
          {notice ? (
            <View style={styles.notice}>
              <Text style={styles.noticeText}>{notice}</Text>
            </View>
          ) : null}
          <JoinScreen onConnected={handleConnected} />
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff' },
  flex: { flex: 1 },
  notice: {
    backgroundColor: '#fdecea',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  noticeText: { color: '#c0392b', fontSize: 14 },
});
