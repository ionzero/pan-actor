// names.js

import { v5 as uuidv5, validate as isUuid } from 'uuid';

/**
 * Turns the name of a group or message type into its ID. Everyone who uses the
 * same name in the same namespace gets the same ID. An ID is returned as it is.
 */
export function nameToId(name, namespace) {
    return isUuid(name) ? name : uuidv5(name, namespace);
}
