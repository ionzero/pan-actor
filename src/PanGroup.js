// PanGroup.js
//
// A group that the actor has joined. Get one from actor.join_group().

import { attachDispatcher } from '@ionzero/dispatcher';
import { nameToId } from './names.js';

export class PanGroup {
    #id;
    #namespace;
    // Message type ID → { name, handlers }. These are the types we ask the node
    // to send us.
    #messageTypes = new Map();
    #isLeaving = false;

    constructor({ actor, name, namespace }) {
        attachDispatcher(this);
        this.actor = actor;
        this.name = name;
        this.#namespace = namespace;
        this.#id = nameToId(name, namespace);
    }

    get_id() {
        return this.#id;
    }

    /**
     * Sends a message to everyone in the group who asked for its type.
     * Returns the message ID, or null if the connection is lost at the moment
     * (see PanActor.send_msg).
     */
    send(message_type, payload, { ttl } = {}) {
        return this.actor.send_msg({
            type: 'broadcast',
            ttl,
            to: {
                group_id: this.#id,
                message_type: nameToId(message_type, this.#namespace)
            },
            payload
        });
    }

    /**
     * Calls `handler` for messages of this type. The node starts sending them
     * after update_group_membership().
     */
    add_message_handler(message_type, handler) {
        const id = nameToId(message_type, this.#namespace);

        if (!this.#messageTypes.has(id)) {
            this.#messageTypes.set(id, { name: message_type, handlers: new Set() });
        }
        this.#messageTypes.get(id).handlers.add(handler);
        this.on(id, handler);
        return id;
    }

    /**
     * Removes one handler, or all of them for this type. The node stops sending
     * the type after update_group_membership().
     */
    remove_message_handler(message_type, handler) {
        const id = nameToId(message_type, this.#namespace);
        const entry = this.#messageTypes.get(id);
        if (!entry) {
            return;
        }

        const removed = handler ? [handler] : [...entry.handlers];
        for (const oldHandler of removed) {
            entry.handlers.delete(oldHandler);
            this.off(id, oldHandler);
        }
        if (entry.handlers.size === 0) {
            this.#messageTypes.delete(id);
        }
    }

    /** Tells the node which message types we want now. */
    update_group_membership() {
        this.#isLeaving = false;
        this.sync_membership();
    }

    /** Leaves the group. No handler is called any more after this. */
    leave() {
        this.#isLeaving = true;
        for (const { name } of [...this.#messageTypes.values()]) {
            this.remove_message_handler(name);
        }
        this.sync_membership();
    }

    /* ---- Called by PanActor ---- */

    /**
     * Tells the node where we stand. Also called after the connection was lost,
     * because the node may have forgotten us, or missed that we were leaving.
     */
    sync_membership() {
        if (this.#isLeaving) {
            this.actor.send_control('leave_group', { group: this.#id });
        } else {
            this.actor.send_control('join_group', {
                group: this.#id,
                message_types: [...this.#messageTypes.keys()]
            });
        }
    }

    route_group_message(message) {
        const id = message.to.message_type;
        const event = { group: this, message_type: id, message };
        this.emit(id, event);

        // So that group.on('chat', ...) works too, and not only with the ID.
        const name = this.#messageTypes.get(id)?.name;
        if (name !== undefined && name !== id) {
            this.emit(name, event);
        }
    }

    join_complete(message) {
        const { status, error, message: explanation } = message.payload;

        if (status === 'ok') {
            this.emit('membership_updated', { group: this, message });
        } else {
            console.warn(`The node refused to add us to group ${this.name}: ${error} (${explanation})`);
            this.emit('join_failed', { group: this, error, message });
        }
    }

    /**
     * Returns whether we have left. If the app joined again before the answer
     * to leave() came, we are still in the group.
     */
    leave_complete(message) {
        if (this.#isLeaving) {
            this.emit('group_left', { group: this, message });
        }
        return this.#isLeaving;
    }
}
