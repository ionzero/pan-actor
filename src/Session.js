// Session.js
//
// Gets an actor logged in to its node, and keeps it logged in.
//
//   DISCONNECTED → CONNECTING → CONNECTED_UNTRUSTED → AUTHENTICATING
//   → AUTHENTICATED
//
// A NodeConnection is one connection. A session is what the app sees: it
// replaces a connection that was lost by a new one.

import { NULL_ID } from '@ionzero/pan-util';
import { ActorError } from './errors.js';
import { NodeConnection } from './NodeConnection.js';
import { Reconnector } from './Reconnector.js';

// Reasons for `login_refused` that can be over in a moment.
const TEMPORARY_REFUSALS = ['unavailable', 'locked_out'];

export class Session {
    #connection = null;
    #reconnector;
    #closedByApp = false;
    // The options of logIn(), the node that the app trusted and our connection
    // ID there. For logging in again.
    #loginOptions = null;
    #trustedNode = null;
    #lastConnId;

    /**
     * @param {object} settings - Those of the PanActor. They are read again for
     *   each connection.
     * @param {object} handlers
     * @param {(message: object) => void} handlers.onMessage
     * @param {() => void} handlers.onStart - The app connects anew, so nothing
     *   of an earlier login counts any more.
     * @param {() => void} handlers.onReturn - Logged in again. Called before the
     *   app hears of it.
     * @param {(event: string, data: object) => void} handlers.emit
     */
    constructor(settings, handlers) {
        this.settings = settings;
        this.handlers = handlers;
        this.state = 'DISCONNECTED';

        this.#reconnector = new Reconnector({
            firstDelay: settings.reconnect_delay,
            connect: () => this.#logInAgain(),
            isHopeless: ({ code, reason }) => code === 'not_trusted'
                || (code === 'login_refused' && !TEMPORARY_REFUSALS.includes(reason)),
            onGiveUp: (error) => handlers.emit('reconnect_failed', { error })
        });
    }

    get nodeId() {
        return this.#connection?.nodeId ?? NULL_ID;
    }

    get connId() {
        return this.#connection?.connId ?? NULL_ID;
    }

    /** The clock of the node that we were last connected to, or null. */
    get clock() {
        return this.#connection?.clock ?? null;
    }

    /**
     * Returns the connection to send with, or null while a lost one is being
     * replaced. Throws if the app forgot to log in.
     */
    getConnection() {
        if (this.state === 'AUTHENTICATED' && this.#connection.isOpen) {
            return this.#connection;
        }
        if (!this.#reconnector.isActive) {
            this.#requireState('AUTHENTICATED');
        }
        return null;
    }

    /** See PanActor.login(). */
    async logIn(options) {
        const node = await this.connect();
        this.#trustedNode = null;
        await this.#askTrust(node, options.trust);

        // A node does not wait forever. If a user took too long to answer, the
        // node has hung up.
        while (this.state === 'DISCONNECTED' && !this.#closedByApp) {
            await this.#connectAndCheck(options.trust);
        }
        if (this.#closedByApp) {
            throw new ActorError('disconnected', 'Closed while logging in');
        }

        await this.authenticate(options);
        this.#loginOptions = options;
    }

    /** One try to replace a connection that was lost after logIn(). */
    async #logInAgain() {
        const resume = this.#lastConnId;
        await this.#connectAndCheck(this.#loginOptions.trust);
        await this.authenticate({ ...this.#loginOptions, resume });

        this.handlers.onReturn();
        this.handlers.emit('reconnected', {
            node_id: this.nodeId,
            conn_id: this.connId,
            address_changed: this.connId !== resume
        });
    }

    /** Connects. Asks `trust` only if this is not the node that it knows. */
    async #connectAndCheck(trust) {
        const node = await this.#openConnection();
        const known = this.#trustedNode;

        const isSameNode = node.urn === known.urn;
        // Someone may have got in between since the last time.
        const isAsSafe = node.verified || !known.verified;
        if (!isSameNode || !isAsSafe) {
            await this.#askTrust(node, trust);
        }
    }

    async #askTrust(node, trust) {
        try {
            if (await trust(node) !== true) {
                throw new ActorError('not_trusted', `The app does not trust ${node.urn}`);
            }
        } catch (error) {
            this.#connection.close();
            throw error;
        }
        this.#trustedNode = node;
    }

    /** See PanActor.connect(). */
    async connect() {
        this.#requireState('DISCONNECTED');
        this.#closedByApp = false;
        this.#forgetLogin();
        this.handlers.onStart();
        return this.#openConnection();
    }

    async #openConnection() {
        this.#requireState('DISCONNECTED');
        this.state = 'CONNECTING';

        const connection = new NodeConnection(this.settings, {
            onMessage: (message) => this.#handleMessage(message),
            onClose: (info) => this.#handleClose(info)
        });
        this.#connection = connection;

        try {
            const node = await connection.open();
            this.state = 'CONNECTED_UNTRUSTED';
            this.handlers.emit('helo', node);
            return node;
        } catch (error) {
            connection.close();
            throw error;
        }
    }

    /** See PanActor.authenticate(). */
    async authenticate({ identity, credential, tokens, resume }) {
        this.#requireState('CONNECTED_UNTRUSTED');
        this.state = 'AUTHENTICATING';

        const connection = this.#connection;
        try {
            await connection.logIn({ identity, credential, tokens, resume });
        } catch (error) {
            connection.close();
            throw error;
        }
        this.#lastConnId = connection.connId;
    }

    close(code, reason) {
        this.#closedByApp = true;
        if (this.state === 'AUTHENTICATED' && this.#connection.isOpen) {
            this.#connection.sendControl('disconnect', { reason });
        }
        this.#connection?.close(code, reason);
        this.#forgetLogin();
    }

    #forgetLogin() {
        this.#reconnector.stop();
        this.#loginOptions = null;
    }

    #handleMessage(message) {
        // Set here and not in authenticate(), which continues a little later.
        // Other messages can arrive together with this one.
        const isLoggedIn = message.type === 'control' && message.payload?.msg_type === 'auth.ok';
        if (isLoggedIn && this.state === 'AUTHENTICATING') {
            this.state = 'AUTHENTICATED';
        }
        this.handlers.onMessage(message);
    }

    #handleClose({ code, reason }) {
        const wasLoggedIn = this.state === 'AUTHENTICATED';
        this.state = 'DISCONNECTED';

        // The app has heard of the lost connection. A failed try to replace it
        // is not another loss.
        if (this.#reconnector.isActive) {
            return;
        }

        // Without logIn() we do not know what to do if another node answers.
        const will_reconnect = wasLoggedIn
            && this.settings.reconnect
            && this.#loginOptions !== null
            && !this.#closedByApp;
        if (will_reconnect) {
            this.#reconnector.start();
        }
        this.handlers.emit('disconnected', { code, reason, will_reconnect });
    }

    #requireState(state) {
        if (this.state !== state) {
            throw new Error(`The actor must be ${state} for this, but it is ${this.state}`);
        }
    }
}
