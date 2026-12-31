// fakeNode.js
//
// A node that does exactly what a test tells it to, including what a real node
// never would.

import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { randomUUID } from 'node:crypto';
import { createVouchsafeIdentity } from 'vouchsafe';
import {
    NULL_ID,
    createHeloToken,
    decodeJsonPayload,
    decodePacket,
    encodePacket
} from '@ionzero/pan-util';

export class FakeNode {
    constructor() {
        this.received = [];
        // A function for each msg_type. A test can replace them.
        this.answers = {
            helo: async (message) => {
                const helo_token = await createHeloToken(this.identity, {
                    nodeId: this.nodeId,
                    nonce: message.nonce,
                    nodeNonce: randomUUID(),
                    serverName: 'Fake node'
                });
                this.sendControl({ msg_type: 'helo', helo_token });
            },
            auth: () => this.sendControl({ msg_type: 'auth.ok', conn_id: this.connId }),
            join_group: ({ group }) => this.sendControl({ msg_type: 'join_group_reply', status: 'ok', group }),
            leave_group: ({ group }) => this.sendControl({ msg_type: 'leave_group_reply', status: 'ok', group })
        };
    }

    async start() {
        this.identity = await createVouchsafeIdentity('fake-node');
        this.nodeId = randomUUID();
        this.connId = randomUUID();
        this.server = new WebSocketServer({ port: 0 });
        this.server.on('connection', (socket) => {
            this.socket = socket;
            socket.on('message', (data) => this.handleData(data));
        });
        await once(this.server, 'listening');
        this.url = `ws://localhost:${this.server.address().port}`;
        return this;
    }

    async handleData(data) {
        const packet = decodePacket(data);
        // Answers in the format of the actor, like a real node.
        this.encoding = packet.version;
        const message = packet.type === 'control' ? decodeJsonPayload(packet) : null;
        this.received.push({ packet, message });
        await this.answers[message?.msg_type]?.(message, packet);
    }

    sendControl(payload) {
        this.send({ type: 'control', to: { node_id: this.nodeId, conn_id: NULL_ID }, payload });
    }

    send(packet) {
        this.socket.send(encodePacket({
            version: this.encoding,
            ttl: 1,
            from: { node_id: this.nodeId, conn_id: NULL_ID },
            ...packet
        }));
    }

    messagesOfType(msgType) {
        return this.received.filter(({ message }) => message?.msg_type === msgType);
    }

    stop() {
        this.server.clients.forEach((socket) => socket.terminate());
        this.server.close();
    }
}
