// The actor on its own, against a node that can misbehave.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Identity } from 'vouchsafe';
import { NULL_ID, PAN_ENCODING_BINARY } from '@ionzero/pan-util';
import { PanActor, ActorError } from '../pan-actor.js';
import { FakeNode } from './helpers/fakeNode.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('PanActor', () => {
    let node;
    let actor;
    let identity;
    let trust;

    before(async () => {
        identity = await Identity.create('test-actor');
    });

    beforeEach(async () => {
        node = await new FakeNode().start();
        actor = new PanActor({ url: node.url, app_id: randomUUID(), request_timeout_ms: 300, reconnect: false });
        trust = ({ urn }) => urn === node.identity.urn;
    });

    afterEach(() => {
        actor.close();
        node.stop();
    });

    function assertCode(promise, code) {
        return assert.rejects(promise, (error) => {
            assert.ok(error instanceof ActorError, error.stack);
            assert.equal(error.code, code);
            return true;
        });
    }

    function countDisconnects() {
        const events = [];
        actor.on('disconnected', (info) => events.push(info));
        return events;
    }

    describe('constructor', () => {
        const badOptions = {
            'an unknown encoding': { url: 'ws://localhost', app_id: randomUUID(), encoding: 'xml' },
            'no url': { app_id: randomUUID() },
            'no app_id': { url: 'ws://localhost' },
            'an app_id that is not a UUID': { url: 'ws://localhost', app_id: 'my-app' },
            'a namespace that is not a UUID': { url: 'ws://localhost', app_id: randomUUID(), namespace: 'x' }
        };
        for (const [description, options] of Object.entries(badOptions)) {
            it(`refuses ${description}`, () => {
                assert.throws(() => new PanActor(options), TypeError);
            });
        }
    });

    describe('login', () => {
        it('logs in, and has an address', async () => {
            await actor.login({ identity, trust });
            assert.equal(actor.state, 'AUTHENTICATED');
            assert.equal(actor.node_id, node.nodeId);
            assert.equal(actor.conn_id, node.connId);
        });

        it('tells the trust function about the node', async () => {
            let seen;
            await actor.login({ identity, trust: (info) => { seen = info; return true; } });
            assert.deepEqual(seen, {
                urn: node.identity.urn,
                // There is no TLS here, so someone could be in between.
                verified: false,
                node_id: node.nodeId,
                server_name: 'Fake node',
                welcome_message: undefined,
                credential: undefined,
                tokens: []
            });
        });

        it('says nothing about itself to a node that it does not trust', async () => {
            await assertCode(actor.login({ identity, trust: () => false }), 'not_trusted');
            await wait(50);

            assert.equal(node.received.length, 1);
            const [{ packet, message }] = node.received;
            assert.deepEqual(Object.keys(message).sort(), ['msg_type', 'nonce']);
            assert.equal(packet.from.conn_id, NULL_ID);
        });

        it('refuses to log in without a trust function', async () => {
            await assert.rejects(actor.login({ identity }), TypeError);
        });

        // A mistake such as returning the node, or a forgotten `await`, must not
        // count as yes.
        for (const answer of [undefined, 'yes', 1, {}]) {
            it(`does not take ${JSON.stringify(answer)} for a yes`, async () => {
                await assertCode(actor.login({ identity, trust: () => answer }), 'not_trusted');
            });
        }

        it('can connect again after the trust function throws', async () => {
            await assert.rejects(actor.login({ identity, trust: () => { throw new Error('oops'); } }), /oops/);
            await actor.login({ identity, trust });
        });

        it('connects again when the user takes too long, without asking twice', async () => {
            let questions = 0;
            await actor.login({
                identity,
                trust: async () => {
                    questions++;
                    node.socket.close();
                    await wait(100);
                    return true;
                }
            });
            assert.equal(questions, 1);
            assert.equal(actor.state, 'AUTHENTICATED');
        });

        it('does not accept another node after connecting again', async () => {
            const firstUrn = node.identity.urn;
            const questions = [];
            await assertCode(actor.login({
                identity,
                trust: async ({ urn }) => {
                    questions.push(urn);
                    if (urn === firstUrn) {
                        node.socket.close();
                        node.identity = await Identity.create('other-node');
                        await wait(100);
                        return true;
                    }
                    return false;
                }
            }), 'not_trusted');
            assert.deepEqual(questions, [firstUrn, node.identity.urn]);
            assert.equal(node.messagesOfType('auth').length, 0);
        });

        it('stops when the app closes it while the user is thinking', async () => {
            await assertCode(actor.login({ identity, trust: () => { actor.close(); return true; } }), 'disconnected');
            await wait(50);
            assert.equal(node.messagesOfType('helo').length, 1);
        });

        it('sends the credential and its tokens', async () => {
            await actor.login({ identity, trust, credential: 'a', tokens: ['b'] });
            const [{ message }] = node.messagesOfType('auth');
            assert.equal(message.credential, 'a');
            assert.deepEqual(message.tokens, ['b']);
        });

        it('explains a refusal', async () => {
            node.answers.auth = () => node.sendControl({ msg_type: 'auth.failed', reason: 'not_admitted', message: 'No' });
            await assertCode(actor.login({ identity, trust }), 'login_refused');
        });
    });

    describe('a node that does not prove who it is', () => {
        it('is refused when it repeats an old token', async () => {
            const answerHelo = node.answers.helo;
            node.answers.helo = () => answerHelo({ nonce: randomUUID() });
            await assertCode(actor.connect(), 'not_verified');
        });

        it('is refused when it sends no token', async () => {
            node.answers.helo = () => node.sendControl({ msg_type: 'helo', i_am: node.identity.urn });
            await assertCode(actor.connect(), 'not_verified');
        });
    });

    describe('the connection', () => {
        it('fails when nobody is there, and can be tried again', async () => {
            const { url } = actor;
            actor.url = 'ws://localhost:1';
            await assertCode(actor.connect(), 'cannot_connect');
            actor.url = url;
            await actor.login({ identity, trust });
        });

        it('fails when the node does not answer', async () => {
            node.answers.helo = () => {};
            await assertCode(actor.connect(), 'cannot_connect');
            assert.equal(actor.state, 'DISCONNECTED');
        });

        it('fails when the node hangs up during the login', async () => {
            node.answers.auth = () => node.socket.close();
            await assertCode(actor.login({ identity, trust }), 'disconnected');
        });

        it('can be closed while it is still opening', async () => {
            const connecting = actor.connect();
            actor.close();
            await assertCode(connecting, 'disconnected');
        });

        it('reports disconnected once when the app closes it, and tells the node', async () => {
            const events = countDisconnects();
            await actor.login({ identity, trust });
            actor.close();
            actor.close();
            await wait(50);
            assert.equal(events.length, 1);
            assert.equal(node.messagesOfType('disconnect').length, 1);
        });

        it('reports disconnected once when the node closes it', async () => {
            const events = countDisconnects();
            await actor.login({ identity, trust });
            node.socket.close(1001, 'going away');
            await wait(50);
            assert.deepEqual(events, [{ code: 1001, reason: 'going away', will_reconnect: false }]);
            assert.throws(() => actor.join_group('lobby'), /must be AUTHENTICATED/);
            assert.throws(() => actor.send_direct({}, 'x'), /must be AUTHENTICATED/);
        });

        it('survives messages that it cannot read or does not know', async () => {
            await actor.login({ identity, trust });
            node.socket.send('nonsense');
            node.sendControl({ msg_type: 'from_the_future' });
            await wait(50);
            assert.equal(actor.state, 'AUTHENTICATED');
        });
    });

    describe('groups', () => {
        it('leaves, and hears nothing more', async () => {
            const left = group.waitFor('group_left', { timeout: 500 });
            group.leave();
            sendToActor(group, chatId, 'too late');
            await left;
            assert.equal(received.length, 0);
            assert.equal(actor.groups.size, 0);
        });

        it('stays when it joins again before the node has answered the leave', async () => {
            group.leave();
            actor.join_group('lobby', { chat: ({ message }) => received.push(message) });
            await wait(50);
            assert.equal(actor.groups.size, 1);
            sendToActor(group, chatId, 'x');
            await wait(50);
            assert.equal(received.length, 1);
        });

        const joinReply = (status, extra) => (message) => {
            node.sendControl({ msg_type: 'join_group_reply', status, group: message.group, ...extra });
        };

        function sendToActor(group, messageType, payload) {
            node.send({ type: 'broadcast', to: { group_id: group.get_id(), message_type: messageType }, payload });
        }

        let received;
        let group;
        let chatId;

        beforeEach(async () => {
            node.answers.join_group = joinReply('ok');
            received = [];
            await actor.login({ identity, trust });
            group = actor.join_group('lobby', { chat: ({ message }) => received.push(message) });
            await group.waitFor('membership_updated');
            [chatId] = node.messagesOfType('join_group')[0].message.message_types;
        });

        it('calls the handler with the bytes', async () => {
            sendToActor(group, chatId, { text: 'hi' });
            await wait(50);
            assert.ok(received[0].payload instanceof Uint8Array);
            assert.equal(new TextDecoder().decode(received[0].payload), '{"text":"hi"}');
        });

        it('lets the app listen by name too', async () => {
            const heard = group.waitFor('chat', { timeout: 500 });
            sendToActor(group, chatId, 'x');
            assert.equal((await heard).data.group, group);
        });

        it('stops calling a handler that was removed', async () => {
            group.remove_message_handler('chat');
            sendToActor(group, chatId, 'x');
            await wait(50);
            assert.equal(received.length, 0);

            group.update_group_membership();
            await wait(50);
            assert.deepEqual(node.messagesOfType('join_group')[1].message.message_types, []);
        });

        it('removes one of two handlers', async () => {
            const others = [];
            const other = (event) => others.push(event);
            group.add_message_handler('chat', other);
            group.remove_message_handler('chat', other);
            sendToActor(group, chatId, 'x');
            await wait(50);
            assert.equal(received.length, 1);
            assert.equal(others.length, 0);
        });

        it('reports a join that failed as a failure', async () => {
            node.answers.join_group = joinReply('failed', { error: 'too_many_groups' });
            const other = actor.join_group('another');
            const { event, data } = await other.waitFor(['join_failed', 'membership_updated']);
            assert.equal(event, 'join_failed');
            assert.equal(data.error, 'too_many_groups');
        });

        it('returns the message ID of what it sends', async () => {
            const groupMessageId = group.send('chat', 'x');
            const directId = actor.send_direct({ node_id: node.nodeId, conn_id: randomUUID() }, 'y');
            await wait(50);
            const [direct, broadcast] = node.received.map(({ packet }) => packet).reverse();
            assert.equal(broadcast.msg_id, groupMessageId);
            assert.equal(direct.msg_id, directId);
            assert.equal(direct.from.conn_id, node.connId);
        });

        it('counts what it sends and receives', async () => {
            group.send('chat', 'x');
            sendToActor(group, chatId, 'x');
            await wait(50);
            const stats = actor.get_stats();
            assert.equal(stats.msgs_out_by_type.group, 1);
            assert.equal(stats.msgs_in_by_type.group, 1);
            assert.ok(stats.bytes_in > 0);
        });

        it('reports errors from the node', async () => {
            const error = actor.waitFor('error', { timeout: 500 });
            node.sendControl({ msg_type: 'error', error_type: 'not_in_group' });
            assert.equal((await error).data.payload.error_type, 'not_in_group');
        });
    });

    it('does not join the group that is reserved for SuperActors', async () => {
        await actor.login({ identity, trust });
        assert.throws(() => actor.join_group('00000000-0000-0000-0000-000000000000'), /reserved/);
    });

    it('gives the app what it needs to decide about the node', async () => {
        const sendControl = node.sendControl.bind(node);
        node.sendControl = (content) => sendControl(
            content.msg_type === 'helo' ? { ...content, credential: 'a token', tokens: ['a vouch'] } : content
        );
        let seen;
        await actor.login({ identity, trust: (info) => { seen = info; return true; } });
        assert.equal(seen.urn, node.identity.urn);
        assert.equal(seen.node_id, node.nodeId);
        assert.equal(seen.credential, 'a token');
        assert.deepEqual(seen.tokens, ['a vouch']);
    });

    it('tells the app how many messages the node dropped', async () => {
        await actor.login({ identity, trust });
        const counts = [];
        actor.on('messages_dropped', ({ count }) => { counts.push(count); });
        node.sendControl({ msg_type: 'messages_dropped', count: 12 });
        await wait(20);
        assert.deepEqual(counts, [12]);
    });

    describe('ping', () => {
        const answerPing = (message, packet) => {
            node.sendControl({ msg_type: 'ping_response', in_reply_to: packet.msg_id, node_id: message.node_id });
        };

        beforeEach(() => actor.login({ identity, trust }));

        it('measures the round trip', async () => {
            node.answers.ping_request = answerPing;
            const time = await actor.ping();
            assert.ok(time > 0 && time < 300);
            assert.equal(node.messagesOfType('ping_request')[0].message.node_id, node.nodeId);
        });

        it('learns the time of its own node, but not from others', async () => {
            // The helo has the time already.
            const now = Date.now() / 1000;
            assert.ok(Math.abs(actor.get_node_time() - now) < 3);

            const answerWithTime = (node_id, time) => (message, packet) => {
                node.sendControl({ msg_type: 'ping_response', in_reply_to: packet.msg_id, node_id, time });
            };
            node.answers.ping_request = answerWithTime(node.nodeId, 5000);
            await actor.ping();
            assert.ok(actor.get_node_time() >= 5000 && actor.get_node_time() < 5002);

            node.answers.ping_request = answerWithTime(randomUUID(), 9000);
            await actor.ping(randomUUID());
            assert.ok(actor.get_node_time() < 5002);
        });

        it('knows no time before it has connected', () => {
            const other = new PanActor({ url: node.url, app_id: randomUUID() });
            assert.equal(other.get_node_time(), null);
        });

        it('can ask about another node, and gives up when nothing comes', async () => {
            const other = randomUUID();
            await assertCode(actor.ping(other, { timeout: 50 }), 'no_answer');
            assert.equal(node.messagesOfType('ping_request')[0].message.node_id, other);
        });

        it('throws when the ping does not get there, and emits no event', async () => {
            const events = [];
            actor.on('undeliverable', () => { events.push('undeliverable'); });
            const stoppedAt = randomUUID();
            node.answers.ping_request = ({ node_id }, packet) => node.sendControl({
                msg_type: 'undeliverable',
                message_id: packet.msg_id,
                node_id,
                reason: 'ttl_expired',
                reported_by: stoppedAt
            });
            await assert.rejects(actor.ping(randomUUID(), { ttl: 1 }), {
                code: 'unreachable',
                reason: 'ttl_expired',
                reported_by: stoppedAt
            });
            await wait(20);
            assert.deepEqual(events, []);
        });

        it('throws when the node does not allow it, and emits no error', async () => {
            const events = [];
            actor.on('error', () => { events.push('error'); });
            node.answers.ping_request = (message, packet) => node.sendControl({
                msg_type: 'error', error_type: 'not_allowed', in_reply_to: packet.msg_id, message: 'no'
            });
            await assertCode(actor.ping(randomUUID()), 'not_allowed');
            await wait(20);
            assert.deepEqual(events, []);
        });

        it('answers the node', async () => {
            node.sendControl({ msg_type: 'ping_request', data: 'abc' });
            await wait(50);
            const [{ message }] = node.messagesOfType('ping_response');
            assert.equal(message.data, 'abc');
            assert.equal(typeof message.in_reply_to, 'string');
        });
    });

    it('works the same with the binary format', async () => {
        actor.encoding = 'binary';
        await actor.login({ identity, trust });
        const heard = actor.waitFor('direct_message', { timeout: 500 });
        node.send({ type: 'direct', to: { node_id: node.nodeId, conn_id: node.connId }, payload: { a: 1 } });
        assert.equal(new TextDecoder().decode((await heard).data.payload), '{"a":1}');
        for (const { packet } of node.received) {
            assert.equal(packet.version.major, PAN_ENCODING_BINARY.major);
        }
    });
});
