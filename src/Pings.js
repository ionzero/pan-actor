// Pings.js
//
// The pings that an actor has sent and is waiting for.

import { ActorError } from './errors.js';

export class Pings {
    #waiting = new Map();  // message ID → { resolve, reject }

    /**
     * Waits for the answer to a ping. Resolves with the round trip in
     * milliseconds. The network usually reports when a ping cannot get there, but
     * that report can be lost too, so there is a time limit.
     */
    waitForAnswer(messageId, timeout) {
        const sentAt = performance.now();

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const error = new ActorError('no_answer', `No answer to a ping within ${timeout} ms`);
                this.handleFailure(messageId, error);
            }, timeout);

            const finish = () => {
                clearTimeout(timer);
                this.#waiting.delete(messageId);
            };
            this.#waiting.set(messageId, {
                resolve: () => {
                    finish();
                    resolve(performance.now() - sentAt);
                },
                reject: (error) => {
                    finish();
                    reject(error);
                }
            });
        });
    }

    handleAnswer(messageId) {
        this.#waiting.get(messageId)?.resolve();
    }

    /** Returns false if this message is not a ping that is still waiting. */
    handleFailure(messageId, error) {
        const ping = this.#waiting.get(messageId);
        ping?.reject(error);
        return ping !== undefined;
    }
}
