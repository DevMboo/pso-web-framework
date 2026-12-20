# pso-chat-angular

**Responsibility: manual validation of the FEI/MEI concept with Angular on PSO 0.3.2: one shell, two microfrontends that cooperate through the
host, a real-time channel, and level 0 (no keys, no `.env`, no Docker).** Its twin with the other framework is
[`pso-chat-vue`](../pso-chat-vue/README.md); both use the same orchestrator code.

| Project | Role |
|---|---|
| `orchestrators/gateway` | the only backend of the browser. Module `chat`: `GET /chat/rooms`, `GET /chat/rooms/:roomId/messages` (`chat:read`), `POST /chat/rooms/:roomId/messages` (`chat:write`, body validated by `SendMessageDto`, author = the token's subject). Messages live in memory (200 per room). Each message is published to the channel `room.{roomId}` as `message.created` |
| `frontends/fei-chat` | the shell (Angular): sign-in, navigation, the one Channels connection, theme |
| `frontends/modules/mei-rooms` | the list of rooms, at `/rooms`. Opening a room asks the host to navigate to the other MEI (`context.navigate("/conversation/<id>")`): a MEI never renders another MEI's page |
| `frontends/modules/mei-conversation` | one room, at `/conversation/:roomId`: the history, then every `message.created` of `room.<id>` through `context.channels.subscribe`; sending through `context.api` |

## How it was made

```bash
pso create workspace pso-chat-angular
pso create orchestrator gateway --template empty
cd orchestrators/gateway
pso make:module chat && pso make:controller chat && pso make:service chat
pso make:route chat listRooms --method GET --path /rooms --guard jwt --scopes chat:read
pso make:route chat listMessages --method GET --path /rooms/:roomId/messages --guard jwt --scopes chat:read
pso make:route chat sendMessage --method POST --path /rooms/:roomId/messages --guard jwt --scopes chat:write
pso make:dto chat send-message
cd ../..
pso make:channel chat room --service gateway --pattern "room.{roomId}" --scopes chat:read
pso create fei chat --framework angular
pso create mei rooms --host chat --framework angular
pso create mei conversation --host chat --framework angular
pso fei:register rooms && pso fei:register conversation
```

Then the code of the domain was written: the bodies of the controller, the service and `RoomAccess` (generated closed: every
subscription refused), the DTO fields, the two MEIs' pages, services and tests, and the scopes (`chat:read` instead of the generated
`rooms:read` / `conversation:read`). In Git Bash, `--path /rooms` needs `MSYS_NO_PATHCONV=1`, or Git Bash turns it into a Windows path.

Fixture rules ([README](../README.md#rules)): the `@pso/*` dependencies point at `packages/<pkg>` with relative `file:` paths, and each
frontend has an `.npmrc` with `install-links=true`. Linked, a `@pso` package would resolve its own `@angular/*` from the checkout's root
`node_modules`, and two copies of the framework break it (Angular injection and signals).

## Run it

```bash
cd support/fixtures/pso-chat-angular
(cd orchestrators/gateway && npm install)
for d in frontends/fei-chat frontends/modules/mei-rooms frontends/modules/mei-conversation; do (cd $d && npm install); done

pso dev --only gateway        # terminal 1: level 0, the development identity is created on the first run
pso frontend:dev              # terminal 2: the shell on http://localhost:4200, the MEIs on 9000 and 9001
pso dev:token --sub ana       # terminal 3: paste it on the sign-in page; carries chat:read and chat:write
pso dev:token --sub bob       # a second person, in another browser window (a private window keeps the sessions apart)
```

Open **Rooms**, pick **General**, write: the other window shows the message without a reload. `pso dev:token --scopes chat:read`
signs a reader: the room shows no composer.

## Tests

```bash
(cd frontends/modules/mei-rooms && npm test)
(cd frontends/modules/mei-conversation && npm test)
(cd frontends/fei-chat && npm test)
```

PSO Testing mounts each MEI through the lifecycle contract with a fake backend and fake Channels: the rooms are listed and opening one
asks the host to navigate; a room shows its history and then a channel event; a message sent here is posted once and shown once
even when the channel echoes it; without `chat:write` there is no composer; an unknown room is "does not exist"; changing room
moves the subscription and unmounting leaves none behind.

After a change to a `ROUTES.pso.ts`, run `npx pso-frontend generate` (or any `pso frontend:*` command) before `npm test`: the tests
import the generated `.pso/generated/mei.ts` and do not regenerate it.

### Angular notes

- `room.page.ts` reads `:roomId` from `ActivatedRoute`, not from a signal `input()`. PSO Testing compiles components just in time,
  and in that mode the router does not bind route parameters to signal inputs (the AOT build does). The parameter would be empty in
  the tests only.
- The composer clears the form element after a send. `[value]` is a one-way binding: when the field is typed and submitted
  before a render, the bound value goes from "" to the text and back to "" without a change Angular can see.

## Verified on 2026-12-20

- `pso validate` and `pso channels:validate` (1 active channel, `room.{roomId}`) pass; the orchestrator compiles.
- Gateway at level 0: `401` without a token; with `pso dev:token` (default scopes `chat:read`, `chat:write`): rooms `200`, send
  `201` (author `dev`, text trimmed), blank text `400`, unknown room `404`.
- Tests: mei-rooms 6/6, mei-conversation 7/7, fei-chat 4/4. Production builds of the three projects succeed.
- In Chrome/Edge (Playwright), `ana` (light theme) and `bob` (dark theme) signed in with development tokens, went from Rooms to the
  conversation, and each message reached the other window in real time (59 ms); no console error, no failed request.
