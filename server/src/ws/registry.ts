import { WS_OPEN, type Connection, type PresenceMember, type ServerFrame } from './types.js';
import { isBackedUp } from './backpressure.js';

export interface BroadcastOptions {
  exceptConnectionId?: string;
  respectBackpressure?: boolean;
  maxBuffered?: number;
}

/**
 * Connection registry + rooms. Holds `connectionId -> Connection` and
 * `groupId -> Set<connectionId>`. join/leave keep both in sync; remove() cleans
 * a closed socket out of every room it was in (SPEC section 5).
 */
export class Registry {
  private readonly connections = new Map<string, Connection>();
  private readonly rooms = new Map<string, Set<string>>();

  add(conn: Connection): void {
    this.connections.set(conn.id, conn);
  }

  get(connectionId: string): Connection | undefined {
    return this.connections.get(connectionId);
  }

  get size(): number {
    return this.connections.size;
  }

  all(): IterableIterator<Connection> {
    return this.connections.values();
  }

  /** Add a connection to a room. Returns false if it was already a member. */
  join(connectionId: string, groupId: string): boolean {
    const conn = this.connections.get(connectionId);
    if (!conn || conn.groups.has(groupId)) return false;
    conn.groups.add(groupId);
    let room = this.rooms.get(groupId);
    if (!room) {
      room = new Set();
      this.rooms.set(groupId, room);
    }
    room.add(connectionId);
    return true;
  }

  /** Remove a connection from a room. Returns false if it was not a member. */
  leave(connectionId: string, groupId: string): boolean {
    const conn = this.connections.get(connectionId);
    if (!conn || !conn.groups.has(groupId)) return false;
    conn.groups.delete(groupId);
    this.dropFromRoom(connectionId, groupId);
    return true;
  }

  /** Remove a closed connection entirely. Returns the groups it was in. */
  remove(connectionId: string): string[] {
    const conn = this.connections.get(connectionId);
    if (!conn) return [];
    const groups = [...conn.groups];
    for (const groupId of groups) this.dropFromRoom(connectionId, groupId);
    this.connections.delete(connectionId);
    return groups;
  }

  membersOf(groupId: string): Connection[] {
    const room = this.rooms.get(groupId);
    if (!room) return [];
    const out: Connection[] = [];
    for (const id of room) {
      const conn = this.connections.get(id);
      if (conn) out.push(conn);
    }
    return out;
  }

  roomSize(groupId: string): number {
    return this.rooms.get(groupId)?.size ?? 0;
  }

  /** Live presence for a group: one entry per distinct user currently connected. */
  presenceFor(groupId: string): PresenceMember[] {
    const seen = new Map<string, PresenceMember>();
    for (const conn of this.membersOf(groupId)) {
      if (!seen.has(conn.userId)) {
        seen.set(conn.userId, {
          userId: conn.userId,
          displayName: conn.displayName,
          online: true,
        });
      }
    }
    return [...seen.values()];
  }

  /**
   * Send a frame to every connection in a group. With respectBackpressure, a
   * backed-up client is skipped this tick instead of queueing unboundedly.
   */
  broadcast(
    groupId: string,
    frame: ServerFrame,
    opts: BroadcastOptions = {},
  ): { sent: number; skipped: number } {
    const data = JSON.stringify(frame);
    let sent = 0;
    let skipped = 0;
    for (const conn of this.membersOf(groupId)) {
      if (opts.exceptConnectionId && conn.id === opts.exceptConnectionId) continue;
      if (conn.ws.readyState !== WS_OPEN) {
        skipped++;
        continue;
      }
      if (opts.respectBackpressure && isBackedUp(conn.ws, opts.maxBuffered ?? 0)) {
        skipped++;
        continue;
      }
      conn.ws.send(data);
      sent++;
    }
    return { sent, skipped };
  }

  private dropFromRoom(connectionId: string, groupId: string): void {
    const room = this.rooms.get(groupId);
    if (!room) return;
    room.delete(connectionId);
    if (room.size === 0) this.rooms.delete(groupId);
  }
}
