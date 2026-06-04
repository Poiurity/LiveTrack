// First screen: enter a display name and a group id, then Connect. Connect trades
// the name for a JWT (POST /sessions) and hands the session + group up to App,
// which opens the WebSocket. Deliberately minimal: two inputs and a button.

import { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  Pressable,
  StyleSheet,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { createSession, type Session } from '../api';
import { API_BASE, DEFAULT_GROUP_ID, DEFAULT_JOIN_CODE } from '../config';

interface Props {
  // Called once a session is obtained; App opens the connection and joins.
  onConnected: (session: Session, groupId: string) => void;
}

export function JoinScreen({ onConnected }: Props) {
  const [displayName, setDisplayName] = useState('');
  const [groupId, setGroupId] = useState(DEFAULT_GROUP_ID);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConnect() {
    const name = displayName.trim();
    if (name.length === 0) {
      setError('Enter a display name.');
      return;
    }
    if (groupId.trim().length === 0) {
      setError('Enter a group id.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const session = await createSession(API_BASE, name);
      onConnected(session, groupId.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <Text style={styles.title}>LiveTrack</Text>
      <Text style={styles.subtitle}>Share live location with your group.</Text>

      <Text style={styles.label}>Display name</Text>
      <TextInput
        style={styles.input}
        value={displayName}
        onChangeText={setDisplayName}
        placeholder="e.g. Alex"
        autoCapitalize="words"
        autoCorrect={false}
        editable={!busy}
        returnKeyType="next"
      />

      <Text style={styles.label}>Group id</Text>
      <TextInput
        style={styles.input}
        value={groupId}
        onChangeText={setGroupId}
        placeholder="group id"
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
      />
      <Text style={styles.hint}>
        Default is the seeded demo group (join code {DEFAULT_JOIN_CODE}).
      </Text>

      {error ? <Text style={styles.error}>{error}</Text> : null}

      <Pressable
        style={[styles.button, busy && styles.buttonDisabled]}
        onPress={handleConnect}
        disabled={busy}
      >
        {busy ? (
          <ActivityIndicator color="#fff" />
        ) : (
          <Text style={styles.buttonText}>Connect</Text>
        )}
      </Pressable>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    padding: 24,
    justifyContent: 'center',
    backgroundColor: '#fff',
  },
  title: { fontSize: 34, fontWeight: '700', color: '#111' },
  subtitle: { fontSize: 15, color: '#666', marginTop: 4, marginBottom: 28 },
  label: { fontSize: 13, fontWeight: '600', color: '#333', marginBottom: 6 },
  input: {
    borderWidth: 1,
    borderColor: '#ccc',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    marginBottom: 16,
  },
  hint: { fontSize: 12, color: '#888', marginTop: -8, marginBottom: 20 },
  error: { color: '#c0392b', marginBottom: 16, fontSize: 14 },
  button: {
    backgroundColor: '#2d6cdf',
    borderRadius: 8,
    paddingVertical: 14,
    alignItems: 'center',
  },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: '#fff', fontSize: 16, fontWeight: '600' },
});
