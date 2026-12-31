// SuperActor.js
//
// A SuperActor configures the node that it is connected to, and can talk to other
// SuperActors (see SuperActors.md). It lives apart from ordinary actors: neither
// can see the messages of the other.
//
//   const manager = new SuperActor({ socket_file: '/etc/pan/superactor.sock', app_id });
//   await manager.login({ identity, trust: ({ urn }) => urn === MY_NODE });
//   await manager.command('pan-node:peers:v1', { command: 'accept', node_id, urns });
//
// Everything it sends is signed, and whatever it receives has been checked: who
// signed it, that it did not come twice, and that it is recent if it comes from
// another SuperActor. A signature says
// who sent a message, and not whether to trust them. That is up to you.
//
// Events:
//
//   news             a question from the node, or something that you asked it to
//                    report: { purpose, content, id, reply_to }
//   direct_message   from another SuperActor: { iss, content, id, reply_to, from }
//   disconnected, reconnected, reconnect_failed, error
//                    as for PanActor. After `reconnected`, the node no longer
//                    knows what you asked it to report, so ask again

import {
    CONTROL_DIRECT_PURPOSE,
    CONTROL_GROUP_ID,
    CONTROL_GROUP_PURPOSE,
    PURPOSES,
    createEnvelope,
    decodeJsonPayload,
    isRecent,
    openEnvelope
} from '@ionzero/pan-util';
import { attachDispatcher } from '@ionzero/dispatcher';
import { ActorError } from './errors.js';
import { PanActor } from './PanActor.js';
import { SeenIds } from './SeenIds.js';
import { nameToId } from './names.js';

const FORWARDED_EVENTS = ['disconnected', 'reconnected', 'reconnect_failed', 'error'];

export class SuperActor {
    #actor;
    #identity = null;
    #nodeUrn = null;
    #waiting = new Map();   // ID of a command → { resolve, reject }
    #seen = new SeenIds();
    // Checking a signature takes a moment. This keeps messages in order.
    #lastMessage = Promise.resolve();

    /**
     * @param {object} options - Those of PanActor, but instead of `url`, it can
     *   have the next one.
     * @param {string} [options.socket_file] - The unix socket of the node.
     */
    constructor({ socket_file, ...options } = {}) {
        attachDispatcher(this);
        const url = socket_file === undefined ? options.url : `ws+unix:${socket_file}:/`;
        this.#actor = new PanActor({ ...options, url, login_purpose: PURPOSES.SUPERACTOR_LOGIN });

        // What the operator lets us do. Set by login().
        this.purposes = [];
        this.control_group_max_ttl = 0;

        for (const event of FORWARDED_EVENTS) {
            this.#actor.on(event, (data) => this.emit(event, data));
        }
        this.#actor.on('disconnected', () => this.#giveUpWaiting());
        this.#actor.on('control', ({ payload }) => this.#handleControl(payload));
        this.#actor.on('direct_message', (message) => this.#handleDirect(message));
    }

    get state() {
        return this.#actor.state;
    }

    /** The address of this SuperActor. It can change, but its URN does not. */
    get address() {
        return { node_id: this.#actor.node_id, conn_id: this.#actor.conn_id };
    }

    /** Connects and logs in. The options are those of PanActor.login(). */
    async login(options) {
        await this.#actor.login({
            ...options,
            trust: async (node) => {
                const isTrusted = await options.trust(node);
                this.#nodeUrn = node.urn;
                return isTrusted;
            }
        });
        this.#identity = options.identity;
    }

    close() {
        this.#actor.close();
        this.#giveUpWaiting();
    }

    /**
     * Gives the node a command, and resolves with its result. Otherwise it throws
     * an ActorError with one of these codes:
     *   declined         the node could do it, but will not. `reason` says why,
     *                    for example set_by_config
     *   command_failed   it makes no sense to the node. See `reason`
     *   no_answer        nothing came back within `timeout`. It may have been
     *                    carried out or not
     *   disconnected     the connection was lost, with the same uncertainty
     *
     * @param {string} purpose - One of `purposes`. The node disconnects us if we
     *   use another one.
     * @param {object} content - Depends on the purpose.
     * @param {object} [options]
     * @param {string} [options.reply_to] - The `id` of the news that this answers.
     * @param {number} [options.timeout]
     */
    async command(purpose, content, { reply_to, timeout = this.#actor.request_timeout } = {}) {
        const answer = await this.#ask({ purpose, content, reply_to }, timeout);
        if (answer.status === 'error' && answer.reason === 'wrong_time') {
            // The clock of the node was set in the meantime. We know the right time
            // from this answer (see #isFromNode).
            return getResult(await this.#ask({ purpose, content, reply_to }, timeout));
        }
        return getResult(answer);
    }

    async #ask(message, timeout) {
        const { envelope, jti } = await this.#seal({ ...message, aud: this.#nodeUrn });

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                finish(reject)(new ActorError('no_answer', `No answer to a command within ${timeout} ms`));
            }, timeout);
            const finish = (callback) => (value) => {
                clearTimeout(timer);
                this.#waiting.delete(jti);
                callback(value);
            };
            this.#waiting.set(jti, { resolve: finish(resolve), reject: finish(reject) });

            if (this.#actor.send_control('control_plane', envelope) === null) {
                finish(reject)(new ActorError('disconnected', 'The connection to the node is lost'));
            }
        });
    }

    #giveUpWaiting() {
        for (const { reject } of [...this.#waiting.values()]) {
            reject(new ActorError('disconnected', 'The connection to the node was lost'));
        }
    }

    /* ---- Other SuperActors ---- */

    /**
     * Receives messages from the control group.
     *
     * @param {object} handlers - A function for each message type. Names are
     *   turned into IDs with the `namespace`, so SuperActors that should
     *   understand each other need the same one. The function gets { iss, content,
     *   id, reply_to, from }: the URN of who sent it, and the address to answer to.
     */
    listen(handlers) {
        const checkedHandlers = {};
        for (const [name, handler] of Object.entries(handlers)) {
            checkedHandlers[name] = ({ message }) => this.#handleGroupMessage(message, handler);
        }
        this.#actor.join_group(CONTROL_GROUP_ID, checkedHandlers);
    }

    /**
     * Sends to all SuperActors that listen for this message type. Without a
     * `ttl`, that is only those on our own node. 1 also reaches those on direct
     * peers. The operator may allow less than you ask for: see
     * control_group_max_ttl. Returns the ID of the message.
     */
    async broadcast(messageType, content, { ttl = 0, reply_to } = {}) {
        const message_type = nameToId(messageType, this.#actor.namespace);
        const { envelope, jti } = await this.#seal({
            purpose: CONTROL_GROUP_PURPOSE, message_type, content, reply_to
        });
        // Being in the group is needed for sending too.
        if (!this.#actor.groups.has(CONTROL_GROUP_ID)) {
            this.#actor.join_group(CONTROL_GROUP_ID);
        }
        this.#actor.groups.get(CONTROL_GROUP_ID).send(message_type, envelope, { ttl });
        return jti;
    }

    /**
     * Sends to one SuperActor, here or on another node. Returns the ID of the
     * message.
     *
     * @param {object} receiver - A message that it sent, with `iss` and `from`.
     */
    async send_direct({ iss, from }, content, { reply_to } = {}) {
        const { envelope, jti } = await this.#seal({
            purpose: CONTROL_DIRECT_PURPOSE, aud: iss, content, reply_to
        });
        this.#actor.send_direct(from, envelope);
        return jti;
    }

    #seal(message) {
        if (this.#identity === null) {
            throw new Error('The SuperActor has to log in first');
        }
        const iat = Math.floor(this.#actor.get_node_time());
        return createEnvelope(this.#identity, { ...message, iat });
    }

    /* ---- What arrives ---- */

    #handleControl(payload) {
        if (payload?.msg_type === 'auth.ok') {
            this.purposes = payload.purposes ?? [];
            this.control_group_max_ttl = payload.control_group_max_ttl ?? 0;
        } else if (payload?.msg_type === 'control_plane') {
            const isExpected = (message) => this.#isFromNode(message);
            this.#check(payload, isExpected, (message) => this.#handleNodeMessage(message));
        }
    }

    /**
     * Messages from our node are never too old for us. They come over a connection
     * that nobody else can write to, and the time in them is the time that counts.
     * If the clock of the node was set, this is how we notice.
     */
    #isFromNode({ iss, iat }) {
        const isFromNode = iss === this.#nodeUrn;
        if (isFromNode) {
            this.#actor.set_node_time(iat);
        }
        return isFromNode;
    }

    #handleNodeMessage({ purpose, content, reply_to, jti: id }) {
        const command = this.#waiting.get(reply_to);
        if (command) {
            command.resolve(content);
        } else {
            this.emit('news', { purpose, content, id, reply_to });
        }
    }

    #handleDirect(packet) {
        const isForUs = ({ purpose, aud }) => purpose === CONTROL_DIRECT_PURPOSE && aud === this.#identity.urn;
        this.#checkPacket(packet, isForUs, (message) => this.emit('direct_message', message));
    }

    #handleGroupMessage(packet, handler) {
        const isForGroup = ({ purpose, message_type: messageType }) => (
            purpose === CONTROL_GROUP_PURPOSE && messageType === packet.to.message_type
        );
        this.#checkPacket(packet, isForGroup, handler);
    }

    /** For messages of other SuperActors, which could contain anything. */
    #checkPacket(packet, isExpected, handler) {
        let envelope = null;
        try {
            envelope = decodeJsonPayload(packet);
        } catch {
            // openEnvelope() refuses null.
        }
        this.#check(envelope, isExpected, ({ iss, content, reply_to, jti: id }) => {
            handler({ iss, content, id, reply_to, from: packet.from });
        });
    }

    /** Opens an envelope, and calls `handler` only if all is well with it. */
    #check(envelope, isExpected, handler) {
        this.#lastMessage = this.#lastMessage.then(async () => {
            try {
                const message = await openEnvelope(envelope);
                // This comes first, because it can correct what time we think it is.
                if (!isExpected(message)) {
                    throw new Error('it is meant for something else');
                }
                if (!isRecent(message, this.#actor.get_node_time())) {
                    throw new Error('it is too old, or a clock is wrong');
                }
                if (!this.#seen.add(message.jti)) {
                    throw new Error('it was here before');
                }
                await handler(message);
            } catch (error) {
                this.#actor._log('Ignoring a control plane message:', error.message);
            }
        });
    }
}

function getResult({ status, reason, message, result }) {
    if (status === 'ok') {
        return result;
    }
    const code = status === 'declined' ? 'declined' : 'command_failed';
    throw new ActorError(code, `The node did not carry out the command: ${message ?? reason}`, reason);
}
