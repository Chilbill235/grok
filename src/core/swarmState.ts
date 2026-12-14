/**
 * Swarm-wide authority flags.
 *
 * alive          - the swarm may keep watching and may sign protective sells
 * armed          - live BUY orders are allowed
 * signingLocked  - no signature of any kind is allowed again (death state)
 *
 * The hard-kill path flips all three atomically and then wipes the key.
 */
class SwarmState {
  alive = true;
  armed = false;
  signingLocked = false;
  terminatedAt: number | null = null;
  terminationCause: string | null = null;
  startedAt = Date.now();
  sessionStartEquityUsd = 0;
  armedAt: number | null = null;

  get isDead(): boolean {
    return !this.alive || this.signingLocked;
  }

  arm(): void {
    if (this.isDead) throw new Error('SWARM_TERMINATED: cannot arm');
    this.armed = true;
    this.armedAt = Date.now();
  }

  disarm(): void {
    this.armed = false;
  }

  terminate(cause: string): void {
    this.alive = false;
    this.armed = false;
    this.signingLocked = true;
    this.terminatedAt = Date.now();
    this.terminationCause = cause;
  }
}

export const swarm = new SwarmState();
