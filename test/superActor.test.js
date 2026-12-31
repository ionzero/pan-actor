// SuperActors with real nodes. Like realNode.test.js, this needs pan-node.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createVouchsafeIdentity } from 'vouchsafe';
import {
    CONTROL_DIRECT_PURPOSE,
    CONTROL_GROUP_ID,
    CONTROL_GROUP_PURPOSE,
    PURPOSES,
    createEnvelope
} from '@ionzero/pan-util';
import { PanActor, SuperActor } from '../pan-actor.js';
import { SeenIds } from '../src/SeenIds.js';

const nodeDirectory = path.resolve(
    process.env.PAN_NODE_DIR ?? fileURLToPath(new URL('../../pan-node', import.meta.url))
);
const helperDirectory = path.join(nodeDirectory, 'src/tests/helpers');
const importHelper = (name) => import(pathToFileURL(path.join(helperDirectory, name)));

const PEERS = 'pan-node:peers:v1';
const ADMIT = 'pan-node:admit:v1';

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

describe('SuperActor with real nodes', function() {
    this.timeout(20000);

    const app_id = randomUUID();
    let helpers;
    let identities;
    let nodes;
    let actors;

    before(async function() {
        if (!fs.existsSync(path.join(helperDirectory, 'testSuperActor.js'))) {
            this.skip();
        }
        helpers = { ...await importHelper('testPeers.js'), ...await importHelper('testSuperActor.js') };
        identities = [await createVouchsafeIdentity('manager'), await createVouchsafeIdentity('monitor')];
    });

    beforeEach(() => {
        nodes = [];
        actors = [];
    });

    afterEach(async () => {
        actors.forEach((actor) => actor.close());
        await Promise.all(nodes.map((node) => node.cleanUp()));
    });

    async function makeNode(settings) {
        const node = await helpers.makePeerNode();
        nodes.push(node);
        identities.forEach((identity) => helpers.allowSuperActor(node, identity, [PEERS, ADMIT]));
        Object.assign(node.config.superactors, settings);
        return node;
    }

    async function login(node, identity = identities[0], options = {}) {
        const superActor = new SuperActor({
            socket_file: helpers.getSocketFile(node), app_id, reconnect_delay_ms: 50, ...options
        });
        actors.push(superActor);
        await superActor.login({ identity, trust: ({ urn, verified }) => urn === node.urn && verified });
        return superActor;
    }

    it('logs in over the socket file, and knows what it may do', async () => {
        const manager = await login(await (await makeNode()).start());
        await wait(20);
        assert.equal(manager.state, 'AUTHENTICATED');
        assert.deepEqual(manager.purposes, [PEERS, ADMIT]);
        assert.equal(manager.control_group_max_ttl, 0);
    });

    it('gives commands, and learns why one was not carried out', async () => {
        const node = await makeNode();
        const friend = { nodeId: randomUUID(), urn: 'urn:vouchsafe:friend.abc' };
        helpers.approve(node, friend);
        await node.start();
        const manager = await login(node);

        const { peers } = await manager.command(PEERS, { command: 'list' });
        assert.deepEqual(peers.map(({ node_id }) => node_id), [friend.nodeId]);
        await assert.rejects(manager.command(PEERS, { command: 'remove', node_id: friend.nodeId }), {
            code: 'declined', reason: 'set_by_config'
        });
        await assert.rejects(manager.command(PEERS, { command: 'dance' }), {
            code: 'command_failed', reason: 'invalid_content'
        });
    });

    it('notices when the clock of the node was set', async () => {
        const manager = await login(await (await makeNode()).start());
        await manager.command(PEERS, { command: 'list' });

        // From here on, our idea of the node's time is an hour ahead.
        const realNow = performance.now.bind(performance);
        performance.now = () => realNow() + 3600 * 1000;
        try {
            assert.deepEqual((await manager.command(PEERS, { command: 'list' })).peers, []);
        } finally {
            performance.now = realNow;
        }
    });

    it('decides about logins', async () => {
        const node = await makeNode();
        node.actors = { ask_superactor: true };
        await node.start();
        const manager = await login(node);
        manager.on('news', ({ purpose, content, id }) => {
            const command = content.credential === 'ticket' ? 'allow' : 'refuse';
            manager.command(purpose, { command }, { reply_to: id });
        });
        await manager.command(ADMIT, { command: 'ready', logins: ['actor'] });

        const tryLogin = async (credential) => {
            const actor = new PanActor({ url: node.actorUrl, app_id });
            actors.push(actor);
            await actor.login({ identity: await createVouchsafeIdentity('guest'), trust: () => true, credential });
        };
        await tryLogin('ticket');
        await assert.rejects(tryLogin('nothing'), { code: 'login_refused', reason: 'not_admitted' });
    });

    it('fails commands at once when the connection is lost, and comes back', async () => {
        const node = await (await makeNode()).start();
        const manager = await login(node);
        const reconnected = manager.waitFor('reconnected', { timeout: 10000 });
        const command = manager.command(PEERS, { command: 'list' });
        const failed = assert.rejects(command, { code: 'disconnected' });
        node.process.kill('SIGKILL');
        // The answer may have been faster.
        await Promise.race([failed, command.then(() => {}, () => {})]);
        await node.ended;
        await node.start();
        await reconnected;
        assert.deepEqual((await manager.command(PEERS, { command: 'list' })).peers, []);
    });

    // The example at the end of SuperActors.md.
    it('can bring a new node into a network, and to the place where it belongs', async () => {
        const settings = { accept_from_outside: 'peers', control_group_max_ttl: 1 };
        const [a, c, d] = [await makeNode(settings), await makeNode(settings), await makeNode(settings)];
        a.config.peer_server.ask_superactor = true;
        helpers.dial(c, a);
        c.config.peer_server.connect_to = [{ node_id: a.nodeId, credential: 'ticket' }];
        helpers.approve(a, d);
        helpers.dial(d, a);
        await a.start();
        await d.start();
        await d.waitForOutput(/connected \(outbound\)/);

        const describe = (node) => ({ node_id: node.nodeId, urns: [node.urn] });

        // D's manager does what the join manager asks for.
        const joinManager = identities[0];
        const managerOfD = await login(d, identities[1]);
        managerOfD.listen({
            please_accept: async (request) => {
                if (request.iss === joinManager.urn) {
                    await managerOfD.command(PEERS, { command: 'accept', ...request.content });
                    await managerOfD.send_direct(request, { url: d.peerUrl, ...describe(d) }, { reply_to: request.id });
                }
            }
        });

        // The join manager at A lets C in, and finds a better place for it.
        const managerOfA = await login(a, joinManager);
        managerOfA.on('news', ({ content, id }) => {
            const command = content.credential === 'ticket' ? 'allow' : 'refuse';
            managerOfA.command(ADMIT, { command }, { reply_to: id });
        });
        let newcomer;
        managerOfA.listen({
            i_am_new: (message) => {
                newcomer = message;
                managerOfA.broadcast('please_accept', message.content, { ttl: 1 });
            }
        });
        managerOfA.on('direct_message', ({ content }) => managerOfA.send_direct(newcomer, content));
        await managerOfA.command(ADMIT, { command: 'ready', logins: ['peer'] });

        // C knows only A.
        await c.start();
        await c.waitForOutput(/connected \(outbound\)/);
        const managerOfC = await login(c, identities[1]);
        managerOfC.on('direct_message', ({ iss, content }) => {
            if (iss === joinManager.urn) {
                managerOfC.command(PEERS, { command: 'connect', ...content });
            }
        });
        await wait(200);
        await managerOfC.broadcast('i_am_new', describe(c), { ttl: 1 });

        await d.waitForOutput(/connected \(inbound\)/);
        const { peers } = await managerOfC.command(PEERS, { command: 'list' });
        const connectedUrns = peers.filter(({ connected }) => connected).map(({ urn }) => urn);
        assert.deepEqual(connectedUrns.sort(), [a.urn, d.urn].sort());
    });

    describe('talks to others', () => {
        it('on the same node, in the control group and directly', async () => {
            const node = await (await makeNode()).start();
            const [manager, monitor] = [await login(node), await login(node, identities[1])];
            const heard = [];
            monitor.listen({
                hello: (message) => {
                    heard.push(message);
                    monitor.send_direct(message, { text: 'hello yourself' }, { reply_to: message.id });
                }
            });
            await wait(50);

            const answer = manager.waitFor('direct_message', { timeout: 2000 });
            const id = await manager.broadcast('hello', { text: 'anyone?' });
            const { data } = await answer;
            assert.deepEqual(data.content, { text: 'hello yourself' });
            assert.equal(data.iss, identities[1].urn);
            assert.equal(data.reply_to, id);
            assert.equal(heard.length, 1);
            assert.equal(heard[0].iss, identities[0].urn);
            assert.deepEqual(heard[0].from, manager.address);
        });

        it('on another node only with a ttl, if both operators allow it', async () => {
            const open = { accept_from_outside: 'peers', control_group_max_ttl: 1 };
            const [nodeA, nodeB] = [await makeNode(open), await makeNode(open)];
            helpers.approve(nodeB, nodeA);
            helpers.dial(nodeA, nodeB);
            await nodeB.start();
            await nodeA.start();
            await nodeA.waitForOutput(/connected \(/);
            const [manager, monitor] = [await login(nodeA), await login(nodeB, identities[1])];
            const heard = [];
            monitor.listen({ hello: ({ content }) => { heard.push(content.text); } });
            await wait(150);
            await manager.broadcast('hello', { text: 'only here' });
            await manager.broadcast('hello', { text: 'next door' }, { ttl: 1 });
            await wait(150);
            assert.deepEqual(heard, ['next door']);
        });

        it('and ignores what is not signed, old, repeated or meant for something else', async () => {
            const node = await (await makeNode()).start();
            const monitor = await login(node, identities[1]);
            const heard = [];
            monitor.listen({ hello: ({ content }) => { heard.push(content.text); } });
            monitor.on('direct_message', ({ content }) => { heard.push(content.text); });

            // Uses the parts below SuperActor, which would not do any of this.
            const [manager] = identities;
            const sender = new PanActor({
                url: `ws+unix:${helpers.getSocketFile(node)}:/`, app_id, login_purpose: PURPOSES.SUPERACTOR_LOGIN
            });
            actors.push(sender);
            await sender.login({ identity: manager, trust: () => true });
            const group = sender.join_group(CONTROL_GROUP_ID);
            await wait(50);

            const now = Math.floor(Date.now() / 1000);
            const { v5 } = await import('uuid');
            const good = {
                purpose: CONTROL_GROUP_PURPOSE, message_type: v5('hello', app_id), iat: now, content: { text: 'good' }
            };
            const seal = async (changes) => (await createEnvelope(manager, { ...good, ...changes })).envelope;

            const goodEnvelope = await seal();
            group.send('hello', goodEnvelope);
            group.send('hello', goodEnvelope);
            group.send('hello', { text: 'not signed' });
            group.send('hello', 'nonsense');
            group.send('hello', await seal({ iat: now - 100, content: { text: 'old' } }));
            group.send('hello', await seal({ message_type: v5('other', app_id), content: { text: 'other type' } }));
            group.send('hello', await seal({ purpose: PEERS, content: { text: 'a command' } }));

            const direct = { purpose: CONTROL_DIRECT_PURPOSE, message_type: undefined, aud: identities[1].urn };
            sender.send_direct(monitor.address, await seal({ content: { text: 'from the group' } }));
            sender.send_direct(monitor.address, await seal({ ...direct, aud: manager.urn, content: { text: 'for me' } }));
            sender.send_direct(monitor.address, await seal({ ...direct, content: { text: 'direct' } }));
            await wait(200);
            assert.deepEqual(heard, ['good', 'direct']);
        });
    });
});

describe('SeenIds', () => {
    it('recognizes an ID for as long as its message could be accepted', () => {
        const seen = new SeenIds();
        assert.equal(seen.add('a', 0), true);
        assert.equal(seen.add('a', 120 * 1000), false);
        assert.equal(seen.add('b', 200 * 1000), true);
        assert.equal(seen.add('a', 200 * 1000), true);
    });
});
