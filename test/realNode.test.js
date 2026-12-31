// The actor with a real pan-node. This needs pan-node next to this directory,
// installed, or its location in PAN_NODE_DIR. Without it, these are skipped.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    Identity,
    createAttestation,
    createVouchToken,
    createVouchsafeIdentity,
    validateTrustChain,
    validateVouchToken
} from 'vouchsafe';
import { PanActor } from '../pan-actor.js';

const nodeDirectory = path.resolve(
    process.env.PAN_NODE_DIR ?? fileURLToPath(new URL('../../pan-node', import.meta.url))
);
const helperFile = path.join(nodeDirectory, 'src/tests/helpers/testNode.js');

describe('PanActor with a real node', function() {
    this.timeout(15000);

    const app_id = randomUUID();
    let helpers;
    let node;
    let actors;

    before(async function() {
        if (!fs.existsSync(helperFile)) {
            this.skip();
        }
        helpers = await import(pathToFileURL(helperFile));
        const { TestNode, makeConfig } = helpers;
        const config = await makeConfig();
        config.tls = { enabled: true };
        node = await new TestNode(config).start();
        assert.equal(node.isRunning, true, node.output);
    });

    after(() => node?.cleanUp());

    beforeEach(() => {
        actors = [];
    });

    afterEach(() => actors.forEach((actor) => actor.close()));

    async function login(options) {
        const actor = new PanActor({ url: node.actorUrl, app_id, reconnect_delay_ms: 50, ...options });
        actors.push(actor);
        await actor.login({
            identity: await Identity.create('test-actor'),
            trust: ({ urn, verified }) => urn === node.urn && verified
        });
        return actor;
    }

    // The function from "Trusting a node" in PAN.md.
    it('can trust any node that an operator vouches for', async () => {
        const PURPOSE = 'example-chat-node';
        const [operator, stranger] = [await createVouchsafeIdentity('operator'), await createVouchsafeIdentity('stranger')];
        const trustedIssuers = { [operator.urn]: [PURPOSE] };
        const trust = async (info) => {
            if (!info.verified || !info.credential) {
                return false;
            }
            const claims = await validateVouchToken(info.credential);
            if (claims.iss !== info.urn) {
                return false;
            }
            const result = await validateTrustChain(info.tokens, info.credential, trustedIssuers, [PURPOSE]);
            return result.valid;
        };

        const nodeIdentity = JSON.parse(fs.readFileSync(node.config.identity.actor_identity_file, 'utf8'));
        const credential = await createAttestation(nodeIdentity.urn, nodeIdentity.keypair, { purpose: PURPOSE });
        const vouchBy = ({ urn, keypair }) => createVouchToken(credential, urn, keypair, { purpose: PURPOSE });

        const cases = [[await vouchBy(operator), true], [await vouchBy(stranger), false]];
        for (const [vouch, isTrusted] of cases) {
            const config = { ...node.config, actor_server: { port: await helpers.findFreePort() }, peer_server: { port: await helpers.findFreePort() } };
            config.identity = { ...node.config.identity, credential, tokens: [vouch] };
            const vouchedNode = await new helpers.TestNode(config).start();
            const actor = new PanActor({ url: vouchedNode.actorUrl, app_id });
            actors.push(actor);
            try {
                const login = actor.login({ identity: await Identity.create('guest'), trust });
                await (isTrusted ? login : assert.rejects(login, { code: 'not_trusted' }));
            } finally {
                await vouchedNode.cleanUp();
            }
        }
    });

    const textOf = (message) => JSON.parse(new TextDecoder().decode(message.payload));

    it('logs in over TLS, with a certificate that the node made itself', async () => {
        const actor = await login();
        assert.equal(actor.state, 'AUTHENTICATED');
    });

    it('passes group messages and direct answers', async () => {
        const alice = await login();
        const bob = await login();
        const question = bob.join_group('help', {
            question: ({ message }) => bob.send_direct(message.from, `re: ${textOf(message)}`)
        });
        await question.waitFor('membership_updated');

        const answer = alice.waitFor('direct_message', { timeout: 2000 });
        alice.join_group('help').send('question', 'how?');
        assert.equal(textOf((await answer).data), 're: how?');
    });

    it('understands an actor with the binary format', async () => {
        const alice = await login({ encoding: 'binary' });
        const bob = await login();
        const heard = [];
        const group = bob.join_group('mixed', { chat: ({ message }) => heard.push(textOf(message)) });
        await group.waitFor('membership_updated');
        alice.join_group('mixed').send('chat', 'hello');
        await alice.ping();
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(heard, ['hello']);
    });

    it('hears that a direct message did not arrive, if it asks', async () => {
        const alice = await login();
        const events = [];
        alice.on('undeliverable', (data) => { events.push(data); });
        const nobody = { node_id: alice.node_id, conn_id: randomUUID() };

        alice.send_direct(nobody, 'anyone?');
        const message_id = alice.send_direct(nobody, 'anyone?', { notify_on_fail: true });
        await alice.ping();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(events, [
            { message_id, node_id: alice.node_id, reason: 'no_actor', reported_by: undefined }
        ]);
    });

    it('cannot ping another node unless its own node allows it', async () => {
        const alice = await login();
        await assert.rejects(alice.ping(randomUUID()), { code: 'not_allowed' });
    });

    it('comes back with its address and groups after the network fails', async () => {
        // A relay between the actor and the node. When the actor's side breaks,
        // the node's side stays open, as it would when a phone moves to another
        // network. So the node does not know that anything happened.
        let actorSide;
        const nodeSides = [];
        const relay = net.createServer((socket) => {
            const nodeSide = net.connect(node.config.actor_server.port, 'localhost');
            nodeSides.push(nodeSide);
            actorSide = socket;
            socket.on('error', () => {});
            nodeSide.on('error', () => {});
            socket.on('data', (data) => nodeSide.write(data));
            nodeSide.on('data', (data) => socket.write(data));
        });
        await new Promise((resolve) => relay.listen(0, resolve));

        const alice = await login({ url: `wss://localhost:${relay.address().port}` });
        const heard = [];
        const group = alice.join_group('lobby', { chat: ({ message }) => heard.push(textOf(message)) });
        await group.waitFor('membership_updated');

        const { conn_id } = alice;
        actorSide.destroy();
        const { data } = await alice.waitFor('reconnected', { timeout: 3000 });
        assert.equal(data.address_changed, false);
        assert.equal(alice.conn_id, conn_id);

        const bob = await login();
        bob.join_group('lobby').send('chat', 'welcome back');
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(heard, ['welcome back']);
        assert.doesNotMatch(node.output, /may come back/);

        actorSide.destroy();
        nodeSides.forEach((socket) => socket.destroy());
        relay.close();
    });

    it('comes back after the node restarts, with a new address', async () => {
        const alice = await login();
        const { conn_id } = alice;
        const heard = [];
        const group = alice.join_group('lobby', { chat: ({ message }) => heard.push(textOf(message)) });
        await group.waitFor('membership_updated');

        await node.stop();
        node.exitCode = null;
        node.output = '';
        const back = alice.waitFor('reconnected', { timeout: 8000 });
        await node.start();
        const { data } = await back;
        assert.equal(data.address_changed, true);
        assert.notEqual(alice.conn_id, conn_id);

        const bob = await login();
        bob.join_group('lobby').send('chat', 'still the same group');
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(heard, ['still the same group']);
    });
});
