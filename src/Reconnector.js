// Reconnector.js
//
// Tries again and again to restore a lost connection.
//
// The time between tries doubles each time, so that a node that is in trouble
// is left alone. It is also partly random. Otherwise, all actors of a node that
// restarts would come back at the same moment, again and again.

const MAX_DELAY_MS = 60 * 1000;

export class Reconnector {
    #timer = null;
    #failures = 0;
    #isActive = false;

    /**
     * @param {object} options
     * @param {() => Promise<void>} options.connect - One try. Throws if it fails.
     * @param {(error: Error) => boolean} options.isHopeless - Whether trying
     *   again would not help.
     * @param {(error: Error) => void} options.onGiveUp - Called if it is hopeless.
     * @param {number} options.firstDelay - In milliseconds.
     */
    constructor(options) {
        this.options = options;
    }

    /** True from the moment that the connection is lost until it is back. */
    get isActive() {
        return this.#isActive;
    }

    start() {
        this.#isActive = true;
        this.#failures = 0;
        this.#tryLater();
    }

    /** Stops trying. A try that is going on now is not interrupted. */
    stop() {
        this.#isActive = false;
        clearTimeout(this.#timer);
    }

    #tryLater() {
        const delay = Math.min(this.options.firstDelay * 2 ** this.#failures, MAX_DELAY_MS);
        const randomPart = 0.5 + Math.random() / 2;  // From 50% to 100%
        this.#timer = setTimeout(() => this.#try(), delay * randomPart);
    }

    async #try() {
        try {
            await this.options.connect();
            this.#isActive = false;
        } catch (error) {
            // stop() may have been called in the meantime.
            if (!this.#isActive) {
                return;
            }
            if (this.options.isHopeless(error)) {
                this.#isActive = false;
                this.options.onGiveUp(error);
                return;
            }
            this.#failures += 1;
            this.#tryLater();
        }
    }
}
