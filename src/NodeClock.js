// NodeClock.js
//
// Keeps track of what time it is for our node. Devices without a clock of their
// own can use this, and so can anything that has to agree with the node on the
// time.

export class NodeClock {
    #time = null;      // What the node said, in seconds since 1970, UTC
    #heardAt = null;   // When it said so, on a clock that is never set

    /** Must be called whenever the node says what time it is. */
    set(time) {
        if (Number.isFinite(time)) {
            this.#time = time;
            this.#heardAt = performance.now();
        }
    }

    /** Returns the time in seconds, or null if the node has not said it yet. */
    get() {
        if (this.#time === null) {
            return null;
        }
        return this.#time + (performance.now() - this.#heardAt) / 1000;
    }
}
