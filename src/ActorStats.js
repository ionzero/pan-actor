// ActorStats.js
//
// Counts what an actor sends and receives.

// The names that apps see, for the packet types.
const KINDS = { control: 'control', direct: 'direct', broadcast: 'group' };

export class ActorStats {
    constructor() {
        this.connected_at = null;
        this.authenticated_at = null;
        this.bytes_in = 0;
        this.bytes_out = 0;
        this.msgs_in_total = 0;
        this.msgs_out_total = 0;
        this.msgs_in_by_type = { direct: 0, group: 0, control: 0, unknown: 0 };
        this.msgs_out_by_type = { direct: 0, group: 0, control: 0, unknown: 0 };
    }

    countIn(packetType, size) {
        this.bytes_in += size;
        this.msgs_in_total += 1;
        this.msgs_in_by_type[KINDS[packetType] ?? 'unknown'] += 1;
    }

    countOut(packetType, size) {
        this.bytes_out += size;
        this.msgs_out_total += 1;
        this.msgs_out_by_type[KINDS[packetType] ?? 'unknown'] += 1;
    }
}
