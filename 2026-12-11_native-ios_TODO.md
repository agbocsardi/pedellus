# Native iOS app — iOS 26, free Apple ID

- [x] Create `ios-app` branch and settle repo location / target / signing constraints.
- [x] Record design and tight implementation scopes in `docs/NATIVE_IOS.md`.
- [ ] Core: protocol, safe pairing/Keychain, transactional event store and outbox.
- [ ] Independent Luna core review; fix findings before integrating.
- [ ] Foreground WebSocket: replay, ack fences, reconnect, outbox, controls.
- [ ] Independent Luna transport review; fix findings before integrating.
- [ ] Native app: design system, avatar, pairing, chat, threads, composer, settings.
- [ ] Independent Luna app review; fix findings before integrating.
- [ ] Build and run on an isolated simulator; check light/dark and accessibility basics.
- [ ] Document verified build/install steps and remaining functionality honestly.
- [ ] Owner follow-up: install on iPhone via Xcode or AltStore Classic; verify refresh.
- [ ] Later: full thread operations/cards/tasks/reactions, media, calls, native integrations.

## Session log

### 2026-12-11

- Continued on clean `ios-app`; confirmed local Xcode 27.2 and XcodeGen.
- Owner selected iOS 26+, free Apple ID and possible AltStore Classic installation.
- Implementation model: Pi DeepSeek v4.1 Flash high, tightly scoped worktrees;
  independent review model: Pi GPT-6 Luna.
- Replaced historical blanket parity claims with the current protocol contract;
  no production connections, entitlement assumptions or implicit notification setup.
- No linked vault note found; private notes were not created or copied into Git.
