// NodeConnection.js
//
// One connection to a node, from connecting until it is closed. It carries out
// the actor's side of the handshake (see Handshake.md), and then passes
// messages in both directions.
//
// A Session makes a new one each time it connects. Nothing that an old
// connection still does can therefore disturb a new one.

import { randomUUID } from 'crypto';
import {
    KeepAlive,
    NULL_ID,
    PAN_ENCODING_BINARY,
    PAN_ENCODING_JSON,
    createLoginToken,
    decodeJsonPayload,
    decodePacket,
    encodePacket,
    isLinkVerified,
    verifyHeloToken
} from '@ionzero/pan-util';
import { ActorError } from './errors.js';
import { NodeClock } from './NodeClock.js';
import { openSocket } from './socket.js';

const OPEN = 1;  // WebSocket.OPEN, which is the same everywhere

export const ENCODINGS = { json: PAN_ENCODING_JSON, binary: PAN_ENCODING_BINARY };

export class NodeConnection {
    // What request() is waiting for, or null.
    #pending = null;
    #isClosed = false;
    // For the login token. Set by open().
    #helo = null;

    /**
     * @param {object} settings - Those of the PanActor.
     * @param {object} handlers
     * @param {(message: object) => void} handlers.onMessage - Control messages
     *   have their payload decoded. The payload of any other is bytes.
     * @param {(info: object) => void} handlers.onClose - Called once, however the
     *   connection ends.
     */
    constructor(settings, handlers) {
        this.settings = settings;
        this.handlers = handlers;
        this.ws = null;
        this.nodeId = NULL_ID;
        this.connId = NULL_ID;
        this.clock = new NodeClock();
        this.keepAlive = new KeepAlive({
            pingInterval: settings.ping_interval,
            timeout: settings.silence_timeout,
            sendPing: () => this.sendControl('ping_request'),
            onSilent: () => this.#abandon()
        });
    }

    /** Connects, and makes the node prove who it is. Returns what we learned. */
    async open() {
        const { ws, link } = await openSocket(this.settings.url);
        if (this.#isClosed) {
            ws.close();
            throw new ActorError('disconnected', 'Closed while connecting');
        }

        this.ws = ws;
        ws.on('message', (data) => this.#handleData(data));
        ws.on('close', (code, reason) => this.#finish(code, reason.toString()));
        // A 'close' event always follows this one.
        ws.on('error', (error) => this.settings._log('Connection error:', error.message));

        const nonce = randomUUID();
        const reply = await this.#request('helo', { nonce }, ['helo']);
        try {
            this.#helo = await verifyHeloToken(reply.payload.helo_token, nonce);
        } catch (error) {
            throw new ActorError('not_verified', `The node did not prove who it is: ${error.message}`);
        }
        this.nodeId = this.#helo.nodeId;
        this.clock.set(this.#helo.time);
        this.settings.stats.connected_at = Date.now();

        return {
            urn: this.#helo.urn,
            // Only someone with access to this machine can be behind a socket file.
            verified: link.isLocal || isLinkVerified(this.#helo, link),
            node_id: this.#helo.nodeId,
            server_name: this.#helo.serverName,
            welcome_message: this.#helo.welcomeMessage,
            // Not checked. Whether these mean anything is up to the app.
            credential: reply.payload.credential,
            tokens: reply.payload.tokens ?? []
        };
    }

    /**
     * Logs in after open(). Throws an ActorError if the node refuses. `resume`
     * is an earlier connection ID, for an actor that comes back.
     */
    async logIn({ identity, credential, tokens, resume }) {
        const token = await createLoginToken(identity, this.settings.login_purpose, this.#helo);
        const reply = await this.#request('auth', { token, credential, tokens, resume }, ['auth.ok', 'auth.failed']);

        if (reply.payload.msg_type === 'auth.failed') {
            const { reason, message } = reply.payload;
            throw new ActorError('login_refused', `The node refused the login: ${message} (${reason})`, reason);
        }
        this.keepAlive.start();
    }

    get isOpen() {
        return this.ws?.readyState === OPEN;
    }

    /** Sends a packet. Returns its message ID. */
    send(message) {
        if (!this.isOpen) {
            throw new Error('Not connected to a node');
        }

        const packet = {
            ...message,
            version: ENCODINGS[this.settings.encoding],
            msg_id: randomUUID(),
            from: { node_id: this.nodeId, conn_id: this.connId }
        };
        const bytes = encodePacket(packet);
        this.ws.send(bytes);
        this.settings.stats.countOut(packet.type, bytes.length);
        return packet.msg_id;
    }

    /** Sends a message to the node itself (see ControlMessages.md). */
    sendControl(msg_type, content) {
        return this.send({
            type: 'control',
            ttl: 1,
            to: { node_id: this.nodeId, conn_id: NULL_ID },
            payload: { ...content, msg_type }
        });
    }

    close(code, reason) {
        this.ws?.close(code, reason);
        this.#finish(code, reason);
    }

    // For a node that does not answer any more. close() would wait for it.
    #abandon() {
        this.ws.terminate();
        this.#finish(1006, 'The node does not answer any more');
    }

    #finish(code, reason) {
        if (this.#isClosed) {
            return;
        }
        this.#isClosed = true;
        this.keepAlive.stop();
        this.#pending?.reject(new ActorError('disconnected', 'The connection was closed'));
        this.handlers.onClose({ code, reason });
    }

    /** Sends a control message, and waits for one of the given replies. */
    #request(msg_type, content, replyTypes) {
        if (!this.isOpen) {
            throw new ActorError('disconnected', 'The connection was closed');
        }
        this.sendControl(msg_type, content);

        const reply = new Promise((resolve, reject) => {
            this.#pending = { replyTypes, resolve, reject };
        });
        const timer = setTimeout(() => {
            this.#pending.reject(new ActorError('cannot_connect', `The node did not answer ${msg_type}`));
        }, this.settings.request_timeout);

        return reply.finally(() => {
            clearTimeout(timer);
            this.#pending = null;
        });
    }

    #handleData(data) {
        if (this.#isClosed) {
            return;
        }
        this.keepAlive.heard();

        let message;
        try {
            message = decodePacket(data);
            // Only control messages are known to be JSON. Everything else is
            // for the app, which gets the bytes.
            if (message.type === 'control') {
                message.payload = decodeJsonPayload(message);
            }
        } catch (error) {
            this.settings._log('Ignoring a message that cannot be read:', error.message);
            return;
        }
        this.settings.stats.countIn(message.type, data.length);

        const msg_type = message.type === 'control' ? message.payload?.msg_type : null;
        // These come regularly while the connection is quiet. Those of other nodes
        // pass through our node, but are about another clock.
        if (msg_type === 'ping_response' && message.payload.node_id === this.nodeId) {
            this.clock.set(message.payload.time);
        }
        const isReply = this.#pending?.replyTypes.includes(msg_type);
        // Set before anyone hears of the login, so that they can send at once.
        if (isReply && msg_type === 'auth.ok') {
            this.connId = message.payload.conn_id;
        }

        this.handlers.onMessage(message);
        if (isReply) {
            this.#pending?.resolve(message);
        }
    }
}
