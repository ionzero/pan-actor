// Losing the connection, and getting it back.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Identity } from 'vouchsafe';
import { PanActor } from '../pan-actor.js';
import { FakeNode } from './helpers/fakeNode.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Reconnecting', () => {
    let node;
    let actor;
    let identity;
    let events;
    let questions;

    before(async () => {
        identity = await Identity.create('test-actor');
    });

    beforeEach(async () => {
        node = await new FakeNode().start();
        actor = new PanActor({
            url: node.url,
            app_id: randomUUID(),
            request_timeout_ms: 200,
            reconnect_delay_ms: 20
        });
        // A list of its own for each test. Events arrive a little later, so the
        // last one of an earlier test can still come now.
        const eventsOfThisTest = [];
        events = eventsOfThisTest;
        for (const name of ['disconnected', 'reconnected', 'reconnect_failed']) {
            actor.on(name, (data) => eventsOfThisTest.push({ name, ...data }));
        }
        questions = 0;
        const firstUrn = node.identity.urn;
        await actor.login({
            identity,
            trust: ({ urn }) => {
                questions++;
                return urn === firstUrn;
            }
        });
    });

    afterEach(() => {
        actor.close();
        node.stop();
    });

    function loseConnection() {
        node.received = [];
        node.socket.terminate();
    }

    const comesBack = () => actor.waitFor('reconnected', { timeout: 1500 });
    const eventNames = () => events.map(({ name }) => name);

    it('comes back with the same address, without asking about the node again', async () => {
        const { connId } = node;
        loseConnection();
        await comesBack();
        await wait(20);

        assert.equal(node.messagesOfType('auth')[0].message.resume, connId);
        assert.deepEqual(eventNames(), ['disconnected', 'reconnected']);
        assert.equal(events[0].will_reconnect, true);
        assert.equal(events[1].address_changed, false);
        assert.equal(questions, 1);
    });

    it('says so when its address has changed', async () => {
        node.connId = randomUUID();
        loseConnection();
        const { data } = await comesBack();
        assert.equal(data.address_changed, true);
        assert.equal(data.conn_id, node.connId);
        assert.equal(actor.conn_id, node.connId);

        // The next time, it asks for the new one.
        loseConnection();
        await comesBack();
        assert.equal(node.messagesOfType('auth')[0].message.resume, node.connId);
    });

    it('joins its groups again, with the same handlers', async () => {
        const received = [];
        const group = actor.join_group('lobby', { chat: ({ message }) => received.push(message) });
        await group.waitFor('membership_updated');
        loseConnection();
        await comesBack();
        await wait(20);

        const [{ message }] = node.messagesOfType('join_group');
        assert.equal(message.group, group.get_id());
        const [chatId] = message.message_types;
        node.send({ type: 'broadcast', to: { group_id: group.get_id(), message_type: chatId }, payload: 'x' });
        await wait(20);
        assert.equal(received.length, 1);
    });

    it('drops messages while it is away, instead of throwing', async () => {
        const group = actor.join_group('lobby');
        await group.waitFor('membership_updated');
        loseConnection();
        await actor.waitFor('disconnected');

        assert.equal(group.send('chat', 'x'), null);
        assert.equal(actor.send_direct({ node_id: node.nodeId, conn_id: node.connId }, 'x'), null);
        await assert.rejects(actor.ping(), { code: 'disconnected' });
        await comesBack();
        assert.equal(typeof group.send('chat', 'x'), 'string');
    });

    it('catches up with groups that it joined or left while it was away', async () => {
        const old = actor.join_group('old');
        await old.waitFor('membership_updated');
        loseConnection();
        await actor.waitFor('disconnected');
        old.leave();
        const fresh = actor.join_group('new');
        await comesBack();
        await wait(20);

        assert.equal(node.messagesOfType('leave_group')[0].message.group, old.get_id());
        assert.equal(node.messagesOfType('join_group')[0].message.group, fresh.get_id());
        assert.deepEqual([...actor.groups.values()], [fresh]);
    });

    it('keeps trying, and reports only one loss', async () => {
        const answerHelo = node.answers.helo;
        node.answers.helo = () => node.socket.terminate();
        loseConnection();
        await wait(250);
        assert.ok(node.messagesOfType('helo').length >= 2);
        node.answers.helo = answerHelo;
        await comesBack();
        await wait(20);
        assert.deepEqual(eventNames(), ['disconnected', 'reconnected']);
    });

    it('asks the app when another node answers, and gives up if it says no', async () => {
        node.identity = await Identity.create('other-node');
        loseConnection();
        const { data } = await actor.waitFor('reconnect_failed', { timeout: 1500 });
        assert.equal(data.error.code, 'not_trusted');
        assert.equal(questions, 2);

        node.received = [];
        await wait(150);
        assert.equal(node.received.length, 0);
        assert.equal(node.messagesOfType('auth').length, 0);
    });

    it('gives up when it is no longer admitted', async () => {
        node.answers.auth = () => node.sendControl({ msg_type: 'auth.failed', reason: 'not_admitted' });
        loseConnection();
        const { data } = await actor.waitFor('reconnect_failed', { timeout: 1500 });
        assert.equal(data.error.reason, 'not_admitted');
    });

    it('tries again when the node is only busy', async () => {
        const answerAuth = node.answers.auth;
        node.answers.auth = () => {
            node.answers.auth = answerAuth;
            node.sendControl({ msg_type: 'auth.failed', reason: 'unavailable' });
        };
        loseConnection();
        await comesBack();
    });

    for (const [moment, delay] of [['before', 0], ['during', 60]]) {
        it(`stops when the app closes it ${moment} a try, and can log in again`, async () => {
            const answerHelo = node.answers.helo;
            node.answers.helo = () => {};
            loseConnection();
            await actor.waitFor('disconnected');
            await wait(delay);
            assert.equal(node.messagesOfType('helo').length, delay === 0 ? 0 : 1);
            actor.close();

            node.received = [];
            await wait(150);
            assert.equal(node.received.length, 0);
            assert.deepEqual(eventNames(), ['disconnected']);

            node.answers.helo = answerHelo;
            await actor.login({ identity, trust: () => true });
        });
    }

    it('does not come back after close()', async () => {
        actor.close();
        await wait(150);
        assert.equal(events[0].will_reconnect, false);
        assert.equal(node.messagesOfType('helo').length, 1);
    });

    it('notices a node that says nothing any more', async () => {
        actor.close();
        actor = new PanActor({
            url: node.url, app_id: randomUUID(), reconnect_delay_ms: 20, ping_interval_ms: 50, silence_timeout_ms: 150
        });
        await actor.login({ identity, trust: () => true });
        const lost = actor.waitFor('disconnected', { timeout: 1000 });
        const { data } = await lost;
        assert.match(data.reason, /does not answer/);
        assert.equal(data.will_reconnect, true);
        assert.ok(node.messagesOfType('ping_request').length >= 1);
    });
});
