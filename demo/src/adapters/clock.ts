import type { Clock } from '../ports.ts';

/**
 * Simulated time: runs `speed` times faster than real time, and can jump ahead, so a 24-hour wait takes a click.
 * At speed 0 it moves only when skipped, as the tests want.
 */
export class SimClock implements Clock {
  #base: number; // simulated time at the last change of speed
  #since = performance.now(); // real time at the last change of speed
  #speed: number;

  constructor(start: Date, speed = 1) {
    this.#base = start.getTime();
    this.#speed = speed;
  }

  now(): Date {
    return new Date(this.#base + (performance.now() - this.#since) * this.#speed);
  }

  get speed(): number {
    return this.#speed;
  }

  setSpeed(speed: number): void {
    this.#base = this.now().getTime();
    this.#since = performance.now();
    this.#speed = speed;
  }

  skip(ms: number): void {
    this.#base += ms;
  }
}
