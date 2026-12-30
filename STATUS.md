# Pan-Actor module

The library that apps use to join a PAN network.

**Phases:** 1 foundations · 2 handshake · 3 actor features · 4 routing · 5 whole-system · 6 cleanup · 7 packaging · 8 release candidate.
`size:` is s, m or l, and is a rough guess.

Some items need items in the other repos. Use the shared `pstatus.conf` so that pstatus can see them.

---
2026-12-26 DONE: Settle the 1.0 actor API id:ACT-API phase:1 type:decision priority:high size:s done:2026-12-26

Decided 2026-12-26: the code is right and the README is out of date. Keep the
code's methods and event names.

- **Connecting:** add `actor.login()`, which does the whole sequence. The separate steps stay. See `ACT-LOGIN`.
- **Handlers get raw bytes.** Payloads do not have to be JSON, and PAN never guesses. An app that always uses JSON can wrap its handlers in a decoder.
- **`send_direct` has no message type.** Directed messages have no type field, so the argument goes. See `ACT-IDS`.

---
2026-12-26 DONE: Fix connection state bugs id:ACT-CONNECT phase:1 needs:ACT-API type:bug size:s done:2026-12-27

- [x] After a failed `connect()`, the actor can never connect again
- [x] `close()` reports `disconnected` twice
- [x] A late event from an old socket can change the state of a new one
- [x] Time limits for the helo and login replies. `request_timeout` is never used

---
2026-12-26 DONE: Fix group handler bugs id:ACT-HANDLERS phase:1 needs:ACT-API type:bug size:s done:2026-12-27

- [x] Removed handlers keep running
- [x] `group.on("chat")` does nothing, because only UUIDs work
- [x] A failed join is reported as a success, or throws
- [x] An unknown message type throws on `err`, which is not defined
- [x] A non-UUID `app_id` gives a confusing error in `join_group`. Check it at the start

---
2026-12-26 DONE: Fix the send methods id:ACT-IDS phase:1 needs:ACT-API type:bug size:s done:2026-12-27

- [x] `send_direct` returns `undefined`, and `group.send` returns a message without an ID. Failure notices need the ID
- [x] Remove the message type argument from `send_direct`. It was never sent
- [x] Check other code that calls `send_direct`, because its arguments change

---
2026-12-26 DONE: Fix the statistics id:ACT-STATS phase:1 type:bug size:s done:2026-12-27

`bytes_in` is always NaN, and broadcasts are not counted under `group`.

---
2026-12-26 DONE: Set up tests that run id:ACT-TESTS phase:1 needs:ACT-CONNECT,ACT-HANDLERS,ACT-IDS,NODE-TESTS type:test size:m done:2026-12-27

The current test imports files that do not exist and uses an API from before the rewrite.

- [x] Tests against a small fake node, for errors and timing
- [x] Tests against a real pan-node
- [x] `npm test` runs them

---
2026-12-26 DONE: Verify the node before logging in id:ACT-VERIFY phase:2 needs:SPEC-HANDSHAKE,ACT-TESTS priority:high size:m done:2026-12-27

See the handshake in the design guide.

- [x] Send a nonce, and check it in the attestation
- [x] Check the certificate fingerprint, or the hostname when a CA issued the certificate
- [x] Accept a self-signed certificate only when the fingerprint check follows
- [x] On TLS, no fingerprint and no matching hostname means unverified
- [x] Give the app the full URN and whether the link was verified. The app decides
- [x] Make it easy to notice that a known address now has a different URN

---
2026-12-26 DONE: Add actor.login() and the new login token id:ACT-LOGIN phase:2 needs:ACT-VERIFY,NODE-AUTH priority:high size:m done:2026-12-27

The one call most apps will use:

    await actor.login({ identity, trust: (node) => node.urn === MY_NODE });

- [x] Connect, verify the node, ask `trust`, log in
- [x] `trust` gets the full URN and whether the link was verified, and may be async, so an app can ask the user
- [x] It is required. Without it, `login` fails instead of trusting any node
- [x] The actor reveals nothing about itself until `trust` says yes
- [x] The token holds the login purpose, the node's nonce and the node's URN
- [x] Optional `credential` and `tokens`, for nodes that admit only vouched actors
- [x] If the user takes too long to answer, connect again and continue without asking, provided the URN is the same
- [x] Clear, different errors for: cannot connect, not verified, not trusted, login refused
- [x] `connect()` and `authenticate()` still work on their own

---
2026-12-26 DONE: Keep in step with node control messages id:ACT-CONTROL phase:3 needs:SPEC-CONTROL,ACT-LOGIN size:s done:2026-12-27

Replaces "Ensure we are in sync with pan node code".

- [x] A join replaces the message types
- [x] Handle every reply and error in `ControlMessages.md`
- [x] Answer the node's pings, and add `actor.ping(node_id)`
- [x] Joining with no handlers works, for actors that only send

---
2026-12-26 DONE: Offer the binary format id:ACT-BINARY phase:3 needs:ACT-LOGIN,NODE-BINARY size:s done:2026-12-27

An `encoding` option. JSON stays the default. Nothing else changes for the app.

---
2026-12-26 DONE: Reconnect and rejoin automatically id:ACT-RECONNECT phase:3 needs:ACT-LOGIN,NODE-KEEPALIVE size:m done:2026-12-27

- [x] Reconnect with a growing, slightly random delay, unless the app closed the connection
- [x] Ask for the previous connection ID
- [x] Rejoin every group
- [x] Tell the app when its address has changed

---
2026-12-26 DONE: Support failure notices id:ACT-NOTIFY phase:4 needs:ACT-IDS,NODE-NOTIFY size:s done:2026-12-28

- [x] `notify_on_fail` option on `send_direct`, off by default
- [x] An `undeliverable` event with the message ID and reason
- [x] Document that no notice does not mean it arrived
- [x] `ping()` throws `unreachable` or `not_allowed`, instead of only running out of time

---
2026-12-28 DONE: Offer the node's time id:ACT-TIME phase:4 needs:NODE-TIME size:s done:2026-12-28

`get_node_time()`, from the helo and from the answers to pings.

---
2026-12-28 DONE: Write the library for SuperActors id:ACT-SUPER phase:4 needs:NODE-SA-COMMANDS size:m done:2026-12-28

- [x] Connect over a unix socket or a port
- [x] Sign commands with the time of the node, and match the answers
- [x] Sign and check messages in the control group and directed ones. A TTL of 0 unless the app asks for more

---
2026-12-26 TODO: Make it work in browsers id:ACT-BROWSER phase:5 needs:ACT-CONTROL priority:high size:m

The package says it supports browsers, but it uses `ws`, Node.js `crypto` and `Buffer`.

- [ ] Use the browser's own WebSocket and crypto there
- [ ] Verify the node by hostname, because pages cannot see the certificate
- [ ] Test in Chrome, Firefox and Safari
- [ ] Document the limit without internet: a page served over plain HTTP has no Web Crypto, except on localhost. Best effort for 1.0

---
2026-12-26 TODO: Split pan-actor.js into files of 200 lines or less id:ACT-SPLIT phase:6 needs:ACT-RECONNECT,ACT-NOTIFY type:cleanup size:s

Done in practice. The longest is `src/PanActor.js` with 320 lines, about half of it comments for app developers. Decide whether that is fine.

---
2026-12-26 TODO: Decide on a good example app to include id:ACT-EXAMPLES phase:7 needs:ACT-BROWSER type:docs size:m

Kept from the earlier list. `pan-chat.mjs` works. The two HTML examples do not.

- [ ] Choose one Node.js and one browser example
- [ ] Remove the rest. `test.js` is gone
- [x] Fix `pan-chat.mjs`: its error handlers fail when a login or connection fails

---
2026-12-26 TODO: Rewrite the README and type definitions id:ACT-README phase:7 needs:ACT-BROWSER,ACT-NOTIFY type:docs size:m

- [ ] README matches the real API, starting with working code and `login()`
- [ ] Explain that payloads are bytes, and show a small JSON decoder that wraps a handler
- [ ] `index.d.ts` still describes `PanAgent`
- [ ] Explain what `from` does and does not prove

---
2026-12-26 TODO: Prepare @ionzero/dispatcher 1.0.0 id:DISP-PKG phase:7 type:release size:s

It lives in its own repo, and both other packages need it published first.

- [ ] Version 1.0.0, not 3.0.0
- [ ] Remove the unused `uuid` dependency
- [ ] `off()` does not remove a handler added with `once()`. Fix or document it
- [ ] Tests and type definitions

---
2026-12-26 TODO: Prepare the pan-actor 1.0.0 package id:ACT-PKG phase:7 needs:ACT-README,ACT-EXAMPLES,ACT-SPLIT,UTIL-PKG type:release size:s

- [ ] Name it `@ionzero/pan-actor`
- [ ] License it LGPL-2.1. The LICENSE file and `package.json` say BSD-3-Clause
- [ ] Version 1.0.0, not 3.0.0
- [ ] Use published versions of the other packages instead of GitHub links
