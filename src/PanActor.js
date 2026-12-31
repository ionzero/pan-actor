// PanActor.js
//
// An actor: connects to a PAN node, logs in, and sends and receives messages.
//
// Most apps need only login(), join_group(), send_direct() and these events:
//
//   direct_message   a message for this actor alone
//   undeliverable    a message sent with notify_on_fail did not arrive (see
//                    send_direct)
//   messages_dropped the node had to drop `count` messages for this actor, because
//                    it was away or too slow. An app that needs them all has to
//                    ask the others again
//   disconnected     the connection to the node is gone. `will_reconnect` says
//                    whether the actor is trying to get it back
//   reconnected      it is back. `address_changed` says whether others have to
//                    learn a new address for this actor
//   reconnect_failed it will not come back, and `error` says why
//   error            the node says that something we sent was wrong
//
// There are more, for apps that want to follow what happens: helo,
// auth_success, auth_failed, control, group_message and message_received.

import { validate as isUuid } from 'uuid';
import { CONTROL_GROUP_ID, FLAGS, PURPOSES } from '@ionzero/pan-util';
import { attachDispatcher } from '@ionzero/dispatcher';
import { ActorError } from './errors.js';
import { ActorStats } from './ActorStats.js';
import { ENCODINGS } from './NodeConnection.js';
import { PanGroup } from './PanGroup.js';
import { Pings } from './Pings.js';
import { Session } from './Session.js';
import { nameToId } from './names.js';

function requireIdentity(identity) {
    if (!identity?.urn || !identity?.keypair) {
        throw new TypeError('Logging in needs a Vouchsafe identity');
    }
}

export class PanActor {
    #session;
    #pings = new Pings();

    /**
     * @param {object} options
     * @param {string} options.url - The address of the node.
     * @param {string} options.app_id - A UUID, the same for every copy of the app.
     * @param {string} [options.namespace] - A UUID for turning names into IDs.
     *   The app ID if left out.
     * @param {number} [options.default_ttl] - How many nodes a message may cross.
     * @param {number} [options.max_ttl]
     * @param {number} [options.request_timeout_ms] - For a reply from the node.
     * @param {string} [options.encoding] - 'json' or 'binary', for the packets
     *   to and from the node. It makes no difference to the app.
     * @param {boolean} [options.reconnect] - Whether to come back by itself when
     *   the connection is lost after login(). True if left out.
     * @param {number} [options.reconnect_delay_ms] - Before the first try.
     * @param {number} [options.ping_interval_ms] - Silence before asking whether
     *   the node is still there.
     * @param {number} [options.silence_timeout_ms] - Silence before giving up on
     *   the connection.
     * @param {boolean} [options.debug]
     */
    constructor(options = {}) {
        const { url, app_id, namespace = app_id } = options;
        if (!url) {
            throw new TypeError('PanActor needs the url of a node');
        }
        if (!isUuid(app_id) || !isUuid(namespace)) {
            throw new TypeError('PanActor needs a UUID as app_id. Make one once, and never change it');
        }
        const { encoding = 'json' } = options;
        if (!Object.hasOwn(ENCODINGS, encoding)) {
            throw new TypeError(`encoding must be one of: ${Object.keys(ENCODINGS).join(', ')}`);
        }
        attachDispatcher(this);

        this.url = url;
        this.app_id = app_id;
        this.namespace = namespace;
        this.default_ttl = options.default_ttl ?? 8;
        this.max_ttl = options.max_ttl ?? 32;
        this.request_timeout = options.request_timeout_ms ?? 10000;
        this.encoding = encoding;
        this.reconnect = options.reconnect ?? true;
        this.reconnect_delay = options.reconnect_delay_ms ?? 1000;
        this.ping_interval = options.ping_interval_ms ?? 30000;
        this.silence_timeout = options.silence_timeout_ms ?? 90000;
        this.debug = Boolean(options.debug);
        // Only SuperActor.js sets this.
        this.login_purpose = options.login_purpose ?? PURPOSES.ACTOR_LOGIN;

        this.stats = new ActorStats();
        this.groups = new Map();  // group ID → PanGroup

        this.#session = new Session(this, {
            onMessage: (message) => this.#handleMessage(message),
            onStart: () => this.groups.clear(),
            onReturn: () => this.#restoreGroups(),
            emit: (event, data) => this.emit(event, data)
        });
    }

    /** One of the states in Session.js, such as 'AUTHENTICATED'. */
    get state() {
        return this.#session.state;
    }

    /** The address of this actor. Others can send to it with send_direct(). */
    get node_id() {
        return this.#session.nodeId;
    }

    get conn_id() {
        return this.#session.connId;
    }

    /**
     * Returns what time it is for our node, in seconds since 1970, UTC, or null
     * before the first connection. Useful on a device without a clock. The node
     * can be wrong, so do not rely on this for anything important.
     */
    get_node_time() {
        return this.#session.clock?.get() ?? null;
    }

    /** For an answer that says what time it is. The usual ones are noticed anyway. */
    set_node_time(seconds) {
        this.#session.clock?.set(seconds);
    }

    /**
     * Connects, checks the node, asks `trust`, and logs in. Throws an
     * ActorError if any of that fails.
     *
     * If the connection is lost later, the actor comes back by itself, with its
     * groups, and with the same address if the node still has it.
     *
     * @param {object} options
     * @param {object} options.identity - The Vouchsafe identity to log in with.
     * @param {(node: object) => boolean|Promise<boolean>} options.trust
     *   Decides whether to trust the node (see connect() for what it gets). It
     *   may take its time, for example to ask the user. The node learns nothing
     *   about this actor until it returns true. It is asked again only if
     *   another node answers later.
     * @param {string} [options.credential] - For nodes that admit only actors
     *   that someone vouches for: a reusable token with purpose actor-connect.
     * @param {string[]} [options.tokens] - The vouches for that credential.
     */
    async login(options = {}) {
        if (typeof options.trust !== 'function') {
            throw new TypeError('login() needs a trust function, to decide whether this is the right node');
        }

        requireIdentity(options.identity);
        await this.#session.logIn(options);
    }

    /**
     * Connects, and makes the node prove who it is. Use this and authenticate()
     * instead of login() to do something in between.
     *
     * Returns what is known about the node:
     *   urn              its identity, which it has proved
     *   verified         whether this connection really ends at that node, with
     *                    nobody in between. Always false for a ws:// address
     *   node_id          the address of the node. It says so itself, and only the
     *                    URN is proved
     *   server_name, welcome_message
     *   credential, tokens   what others say about this node, if it sent any. Not
     *                    checked. See "Trusting a node" in PAN.md
     */
    async connect() {
        return this.#session.connect();
    }

    /**
     * Logs in after connect(). See login() for the options. `resume` is the
     * conn_id of an earlier connection to this node, to get that address back.
     */
    async authenticate(options = {}) {
        requireIdentity(options.identity);
        await this.#session.authenticate(options);
    }

    /** Leaves the node. Nothing is kept there for this actor to come back to. */
    close(code = 1000, reason = 'client close') {
        this.#session.close(code, reason);
    }

    /**
     * Joins a group, and returns it at once. You can send to it right away.
     *
     * @param {string} name - The same name gives the same group to every copy
     *   of the app. A UUID is used as the group ID itself.
     * @param {object} [handlers] - A function for each message type to receive.
     *   Leave it out to only send.
     */
    join_group(name, handlers = {}) {
        // Throws if the app has not logged in.
        this.#session.getConnection();

        const id = nameToId(name, this.namespace);
        const isSuperActor = this.login_purpose === PURPOSES.SUPERACTOR_LOGIN;
        if (id === CONTROL_GROUP_ID && !isSuperActor) {
            throw new TypeError('The group ID with all zeros is reserved. Our node would disconnect us');
        }
        let group = this.groups.get(id);
        if (!group) {
            group = new PanGroup({ actor: this, name, namespace: this.namespace });
            this.groups.set(id, group);
        }

        for (const [messageType, handler] of Object.entries(handlers)) {
            group.add_message_handler(messageType, handler);
        }
        group.update_group_membership();
        return group;
    }

    /**
     * Sends a message to one actor. Returns the message ID, or null if the
     * connection is lost at the moment (see send_msg).
     *
     * @param {object} to - The `from` of a message that the actor sent.
     * @param {*} payload - Bytes are sent as they are, anything else as JSON.
     * @param {object} [options]
     * @param {number} [options.ttl] - How many nodes the message may cross.
     * @param {boolean} [options.notify_on_fail] - Whether to emit the event
     *   `undeliverable` if the network cannot deliver it. That event has the
     *   message_id, the node_id that it was for, and a reason:
     *     no_route      a node on the way did not know where to send it
     *     ttl_expired   it would have to cross more nodes than its ttl allows
     *     no_actor      the actor is not there, at least not at the moment
     *     no_key        it could not be encrypted for the other node
     *   No event does not mean that the message arrived. Only an answer from
     *   the other actor shows that.
     */
    send_direct({ node_id, conn_id }, payload, { ttl, notify_on_fail = false } = {}) {
        const flags = notify_on_fail ? FLAGS.NOTIFY_ON_FAIL : 0;
        return this.send_msg({ type: 'direct', ttl, flags, to: { node_id, conn_id }, payload });
    }

    /**
     * Asks whether a node can be reached. Resolves with the time it took in
     * milliseconds. Otherwise it throws an ActorError with one of these codes:
     *   unreachable   the ping did not get there. `reason` is as in send_direct,
     *                 and `reported_by` is the node where it stopped
     *   no_answer     nothing came back within `timeout`
     *   not_allowed   our node does not let us ping other nodes. By default, it
     *                 lets nobody do that
     *
     * With a small ttl, `reported_by` shows the way to a node: the first node on
     * the way with ttl 1, the second one with ttl 2, and so on.
     *
     * To ask whether an actor is there, send it a message that it answers.
     *
     * @param {string} [node_id] - Our own node if left out.
     */
    async ping(node_id = this.node_id, { timeout = this.request_timeout, ttl } = {}) {
        const messageId = this.send_control('ping_request', { node_id, ttl });
        if (messageId === null) {
            throw new ActorError('disconnected', 'The connection to the node is lost');
        }
        return this.#pings.waitForAnswer(messageId, timeout);
    }

    /**
     * Sends a direct or broadcast packet. Returns its message ID.
     *
     * While the actor is trying to get a lost connection back, the message is
     * dropped and this returns null. Any PAN message can be lost, and an app
     * should not need a second way of handling that.
     */
    send_msg(message) {
        const connection = this.#session.getConnection();
        const ttl = Math.min(message.ttl ?? this.default_ttl, this.max_ttl);
        return connection ? connection.send({ ...message, ttl }) : null;
    }

    /**
     * Sends a message to the node itself (see ControlMessages.md). Returns null
     * like send_msg().
     */
    send_control(msg_type, content) {
        const connection = this.#session.getConnection();
        return connection ? connection.sendControl(msg_type, content) : null;
    }

    /** Returns a copy of the counts. */
    get_stats() {
        return structuredClone({ ...this.stats });
    }

    #restoreGroups() {
        for (const group of this.groups.values()) {
            group.sync_membership();
        }
    }

    #handleMessage(message) {
        if (message.type === 'control') {
            this.emit('control', message);
            this.#handleControl(message);
        } else if (message.type === 'direct') {
            this.emit('direct_message', message);
        } else if (message.type === 'broadcast') {
            this.groups.get(message.to.group_id)?.route_group_message(message);
            this.emit('group_message', message);
        }
        this.emit('message_received', message);
    }

    #handleControl(message) {
        const { msg_type, group: groupId } = message.payload ?? {};

        switch (msg_type) {
            case 'auth.ok':
                this.stats.authenticated_at = Date.now();
                this.emit('auth_success', message);
                break;

            case 'auth.failed':
                this.emit('auth_failed', message);
                break;

            case 'join_group_reply':
                this.groups.get(groupId)?.join_complete(message);
                break;

            case 'leave_group_reply':
                if (this.groups.get(groupId)?.leave_complete(message)) {
                    this.groups.delete(groupId);
                }
                break;

            case 'ping_request':
                this.send_control('ping_response', {
                    in_reply_to: message.msg_id,
                    node_id: this.node_id,
                    data: message.payload.data
                });
                break;

            case 'ping_response':
                this.#pings.handleAnswer(message.payload.in_reply_to);
                break;

            case 'undeliverable':
                this.#handleUndeliverable(message);
                break;

            case 'messages_dropped':
                this.emit('messages_dropped', { count: message.payload.count });
                break;

            case 'disconnect':
                // The node closes the connection next, and the actor then comes
                // back like after any other loss.
                this._log('The node is disconnecting us:', message.payload.reason);
                break;

            case 'error':
                if (this.#isRefusedPing(message.payload)) {
                    break;
                }
                console.warn(`The node reports an error: ${message.payload.error_type}`, message.payload);
                this.emit('error', message);
                break;
        }
        // Anything else may come from a newer node, and is ignored.
    }

    #handleUndeliverable({ payload }) {
        const { message_id, node_id, reason, reported_by } = payload;

        const error = new ActorError('unreachable', `Node ${node_id} cannot be reached (${reason})`, reason);
        error.reported_by = reported_by;
        const isPing = this.#pings.handleFailure(message_id, error);
        if (!isPing) {
            this.emit('undeliverable', { message_id, node_id, reason, reported_by });
        }
    }

    /** ping() throws the error then, so it needs no event as well. */
    #isRefusedPing({ error_type, in_reply_to, message }) {
        return this.#pings.handleFailure(in_reply_to, new ActorError(error_type, message));
    }

    _log(...args) {
        if (this.debug) {
            console.log('[PanActor]', ...args);
        }
    }
}
