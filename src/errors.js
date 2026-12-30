// errors.js

/**
 * Thrown when an actor cannot connect or log in, or gets no answer. `code` says
 * why:
 *
 *   cannot_connect   there is no node at this address, or it did not answer
 *   not_verified     it answered, but did not prove who it is
 *   not_trusted      the app's `trust` function said no
 *   login_refused    the node did not let this identity in
 *                    (`reason` has the reason that the node gave)
 *   disconnected     the connection was lost or closed in the meantime
 *   no_answer        nobody answered a ping
 *   unreachable      a ping did not get to the node. `reason` is one of those of
 *                    the `undeliverable` event, and `reported_by` is the node
 *                    where the ping stopped
 *   not_allowed      our node does not let us ping other nodes
 *   declined, command_failed
 *                    only for SuperActors. See SuperActor.command()
 */
export class ActorError extends Error {
    constructor(code, message, reason) {
        super(message);
        this.name = 'ActorError';
        this.code = code;
        this.reason = reason;
    }
}
