import { EventEmitter } from 'node:events';
import type { AppEvent } from './types.js';

/**
 * Single high-throughput bus. Bots publish; the WebSocket hub and the
 * persistence layer subscribe. A small recent-event ring lets a fresh GUI
 * client render immediate context on connect.
 */
export class EventBus {
  private readonly emitter = new EventEmitter({ captureRejections: true });
  private readonly recent: AppEvent[] = [];
  private readonly recentLogs: AppEvent[] = [];
  private readonly recentLimit: number;
  private readonly logLimit: number;

  constructor(recentLimit = 250, logLimit = 150) {
    this.recentLimit = recentLimit;
    this.logLimit = logLimit;
    this.emitter.setMaxListeners(64);
    this.emitter.on('error', (err: unknown) => {
      // A broken listener must never take down the trading engine.
      // eslint-disable-next-line no-console
      console.error('[eventBus] listener error:', err instanceof Error ? err.message : err);
    });
  }

  emitEvent(event: AppEvent): void {
    this.recent.push(event);
    if (this.recent.length > this.recentLimit) this.recent.splice(0, this.recent.length - this.recentLimit);
    if (event.kind === 'LOG' || event.kind === 'AUDIT_STEP' || event.kind === 'AUDIT_VERDICT') {
      this.recentLogs.push(event);
      if (this.recentLogs.length > this.logLimit) {
        this.recentLogs.splice(0, this.recentLogs.length - this.logLimit);
      }
    }
    this.emitter.emit('event', event);
  }

  onEvent(listener: (event: AppEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }

  recentEvents(limit = 60): AppEvent[] {
    return this.recent.slice(-limit);
  }

  /** Radar and pulse frames are noisy; a fresh GUI still needs the log history. */
  recentLogEvents(limit = 80): AppEvent[] {
    return this.recentLogs.slice(-limit);
  }
}

export const eventBus = new EventBus();
