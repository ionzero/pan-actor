#!/usr/bin/env node
/**
 * pan-chat.mjs
 *
 * Minimal interactive PAN chat tester using the new PanActor interface.
 *
 * Flow:
 *  1) login(), which asks decideTrust() about the node
 *  2) join_group()
 *  3) interactive chat
 *
 * Commands:
 *   /status <msg>
 *   /quit
 */

import fs from "node:fs";
import readline from "node:readline";
import process from "node:process";

import PanActor from "../pan-actor.js";
import { Identity } from "vouchsafe";

/* ------------------------------------------------------------ */
/* Argument parsing                                             */
/* ------------------------------------------------------------ */

function parseArgs(argv) {
    const args = {
        url: null,
        identityPath: null,
        group: null,
        appId: "da19daa2-1c45-4257-9690-947598760c0e",
        namespace: null,
        ttl: null,
    };

    const positional = [];

    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];

        if (a === "--app-id") {
            args.appId = argv[++i];
            continue;
        }
        if (a === "--namespace") {
            args.namespace = argv[++i];
            continue;
        }
        if (a === "--ttl") {
            const v = Number(argv[++i]);
            args.ttl = Number.isFinite(v) ? v : null;
            continue;
        }
        if (a === "--nick") {
            args.nickname = argv[++i];
            continue;
        }

        positional.push(a);
    }

    args.url = positional[0] || null;
    args.identityPath = positional[1] || null;
    args.group = positional[2] || null;

    return args;
}

/* ------------------------------------------------------------ */
/* Helpers                                                      */
/* ------------------------------------------------------------ */

function shortId(str, len = 8) {
    if (!str || typeof str !== "string") return "?";
    return str.length <= len ? str : str.slice(0, len);
}

function formatFrom(msg) {
    const f = msg?.from || {};
    return `${shortId(f.node_id, 6)}/${shortId(f.conn_id, 6)}`;
}

/* ------------------------------------------------------------ */
/* Trust decision                                               */
/* ------------------------------------------------------------ */

// Set PAN_TRUST_URNS to the URNs of the nodes you want to use, separated by
// commas. Without it, this example uses any node, and shows which one it is.
function decideTrust(node) {
    const link = node.verified ? "verified" : "NOT VERIFIED, someone could be in between";
    console.log(`[trust] ${node.server_name || "node"} is ${node.urn}`);
    console.log(`[trust] connection: ${link}`);

    if (!process.env.PAN_TRUST_URNS) {
        return true;
    }
    const trustedUrns = process.env.PAN_TRUST_URNS.split(",").map((urn) => urn.trim());
    return trustedUrns.includes(node.urn);
}

/* ------------------------------------------------------------ */
/* Main                                                         */
/* ------------------------------------------------------------ */

async function main() {
    const args = parseArgs(process.argv);

    if (!args.url || !args.identityPath || !args.group) {
        console.error(
            "Usage: node pan-chat.mjs <ws_url> <identity.json> <group> " +
            "[--app-id PANChat] [--namespace uuid] [--ttl n] [--nick name]"
        );
        process.exit(2);
    }

    const idData = JSON.parse(fs.readFileSync(args.identityPath, "utf8"));
    const identity = await Identity.from(idData);
    let group;
    //console.log(identity);
    let nick = identity.urn.split(/[:\.]/)[2]
    let myName = args.nickname || nick;
    let myStatus = 'online'; 
    const peerStatus = new Map();

    const actor = new PanActor({
        url: args.url,
        app_id: args.appId,
        namespace: args.namespace || args.appId,
        default_ttl: args.ttl ?? 8,
        max_ttl: 32,
        debug: false,
    });

    actor.on("disconnected", ({ reason, will_reconnect }) => {
        const next = will_reconnect ? ", trying to come back" : "";
        console.log(`[net] disconnected (${reason || "connection lost"})${next}`);
    });

    actor.on("reconnected", ({ address_changed }) => {
        console.log(`[net] back again${address_changed ? ", with a new address" : ""}`);
    });

    actor.on("reconnect_failed", ({ error }) => {
        console.log(`[net] cannot come back: ${error.message}`);
        process.exit(1);
    });

    actor.on("error", (err) => {
        console.error(`[net] error: ${err.payload.message}`);
    });

    /* ---------------- LOGIN ---------------- */

    try {
        await actor.login({ identity, trust: decideTrust });
    } catch (error) {
        console.error(`[auth] ${error.message}`);
        process.exit(1);
    }
    console.log(`[auth] ok node_id=${actor.node_id}`);
    console.log(`[auth] ok conn_id=${actor.conn_id}`);
    console.log(`[auth] actor=${identity.urn}`);

    // trigger group join
    group = actor.join_group(args.group, {
        chat: (event) => {
            const payload = JSON.parse(new TextDecoder().decode(event.message.payload));
            const text = payload?.text ?? String(payload ?? "");
            const peer_id = event.message.from.node_id + ":" + event.message.from.conn_id;  
            const peer_status = peerStatus.get(peer_id);
            let name;
            if (peer_status) {
                name = peer_status.name;
            } else {
                name = formatFrom(event.message);
            }
            console.log(`${name}: ${text}`);
        },
        status: (event) => {
            const payload = JSON.parse(new TextDecoder().decode(event.message.payload));
            const text = payload?.text ?? String(payload ?? "");
            const peer_id = event.message.from.node_id + ":" + event.message.from.conn_id;  
            const old_peer_status = peerStatus.get(peer_id);
            // only show if we get a new status.
            if (!old_peer_status || old_peer_status.name != payload.name || old_peer_status.text != payload.text) {
                peerStatus.set(peer_id, { name: payload.name, text: text });
                console.log(`${payload.name} status -> ${text}`);
            }
        },
    });

    console.log(`[group] joining ${args.group}`);
    let joinResult = await group.waitFor('membership_updated', { 
        match: (evt) => {
            return group.get_id() == evt.data.message.payload.group;
        } 
    });

    group.send("status", { name: myName, text: myStatus });
    setInterval(() => {
        group.send("status", { name: myName, text: myStatus });
    }, 5000);
    console.log("[status] set online");

    /* ---------------- INTERACTIVE LOOP ---------------- */

    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: true,
    });

    let quitting = false;

    async function gracefulQuit() {
        if (quitting) return;
        quitting = true;

        try {
            myStatus = "offline";
            await group.send("status", { name: myName, text: myStatus });
            console.log("[status] set offline");
        } catch {}

        actor.close(1000, "quit");
        rl.close();
        process.exit(0);
    }

    process.on("SIGINT", gracefulQuit);
    process.on("SIGTERM", gracefulQuit);

    console.log("Type a message. Commands: /status <msg>, /quit");

    rl.on("line", async (line) => {
        const s = line.trim();
        if (!s) return;

        if (s === "/quit") {
            await gracefulQuit();
            return;
        }

        if (s.startsWith("/status")) {
            const text = s.slice(7).trim() || "online";
            myStatus = text;
            await group.send("status", { name: myName, text: myStatus });
            console.log(`[status] set ${text}`);
            return;
        }
        if (s.startsWith("/nick")) {
            const text = s.slice(5).trim() || "online";
            myName = text;
            await group.send("status", { name: myName, text: myStatus });
            console.log(`[status] set ${text}`);
            return;
        }

        await group.send("chat", { text: s });
    });
}

main().catch((e) => {
    console.error("fatal:", e);
    process.exit(1);
});
