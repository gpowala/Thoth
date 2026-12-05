/**
 * Trailing-edge debouncer with an optional max wait: `trigger()` (re)starts the
 * delay, but the callback runs at least every `maxWait` ms while triggers keep
 * coming, so a steady stream of changes cannot postpone it forever.
 */
export class Debouncer {
    private timer: NodeJS.Timeout | null = null;
    private firstTrigger: number | null = null;

    constructor(
        private readonly fn: () => void,
        private readonly delay: number,
        private readonly maxWait?: number,
        private readonly now: () => number = Date.now
    ) {}

    get pending(): boolean {
        return this.timer !== null;
    }

    trigger(): void {
        const now = this.now();
        if (this.firstTrigger === null) this.firstTrigger = now;
        let wait = this.delay;
        if (this.maxWait !== undefined) {
            wait = Math.max(0, Math.min(wait, this.firstTrigger + this.maxWait - now));
        }
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => this.run(), wait);
    }

    /** Runs a pending call immediately. */
    flush(): void {
        if (this.timer) this.run();
    }

    cancel(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.firstTrigger = null;
    }

    private run(): void {
        this.cancel();
        this.fn();
    }
}
