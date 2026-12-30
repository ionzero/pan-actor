// socket.js
//
// Opens the connection to a node, and finds out what it shows about the other
// side. This is the only file that depends on Node.js for its networking.

import { createHash } from 'crypto';
import WebSocket from 'ws';
import { ActorError } from './errors.js';

const CONNECT_TIMEOUT_MS = 8000;

/**
 * Returns the open socket, and `link`: what is known about the connection, for
 * isLinkVerified() in pan-util. `link.isLocal` is true for a unix socket, with a
 * URL such as ws+unix:/path/to/file.sock:/
 */
export function openSocket(url) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, {
            handshakeTimeout: CONNECT_TIMEOUT_MS,
            // This accepts any certificate, because a node may have made its
            // own. PanActor then checks that it belongs to the node.
            rejectUnauthorized: false
        });
        let link = {};

        ws.once('upgrade', (response) => {
            link = describeLink(response.socket, url);
        });
        ws.once('open', () => resolve({ ws, link }));
        ws.once('error', (error) => {
            reject(new ActorError('cannot_connect', `Cannot connect to ${url}: ${error.message}`));
        });
    });
}

function describeLink(socket, url) {
    if (url.startsWith('ws+unix:')) {
        return { isLocal: true };
    }
    // Without TLS there is nothing to see, so the link cannot be verified.
    if (!socket.encrypted) {
        return {};
    }

    const certificate = socket.getPeerCertificate();
    return {
        certificateFingerprint: createHash('sha256').update(certificate.raw).digest('hex'),
        // True only if a certificate authority issued it for this hostname.
        confirmedHostname: socket.authorized ? new URL(url).hostname : undefined
    };
}
