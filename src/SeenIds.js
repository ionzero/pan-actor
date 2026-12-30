// SeenIds.js
//
// Remembers the IDs of recent messages, to recognize one that comes again.

import { MAX_TIME_DIFFERENCE } from '@ionzero/pan-util';

// An older message is refused because of its time, so its ID no longer matters.
// It can be from as far in the future as in the past.
const KEEP_MS = 2.5 * MAX_TIME_DIFFERENCE * 1000;

export class SeenIds {
    // ID → when it was added. A Map keeps the order, so the oldest are first.
    #addedAt = new Map();

    /** Returns false if the ID was here already. */
    add(id, now = performance.now()) {
        for (const [oldId, addedAt] of this.#addedAt) {
            if (now - addedAt <= KEEP_MS) {
                break;
            }
            this.#addedAt.delete(oldId);
        }
        if (this.#addedAt.has(id)) {
            return false;
        }
        this.#addedAt.set(id, now);
        return true;
    }
}
