# homebridge-bose-soundbar

Control the volume and mute of a **Bose Smart Soundbar 900** (also 700 / Ultra / other Bose "Smart" speakers) from HomeKit. Control happens locally over the soundbar's WebSocket; Bose's cloud is used only to get the token the soundbar insists on.

## How it shows up in Home

A **lightbulb** named after your soundbar:

| HomeKit | Soundbar |
|---|---|
| On / Off | Unmuted / Muted |
| Brightness % | Volume (100% = `maxVolume`) |
| **Dialogue Mode** switch | Dialogue mode on / off (`dialogueSwitch`, default on) |

Siri: "Set Soundbar to 30%", "Turn off Soundbar" (mute). "Turn on Soundbar Dialogue Mode". Changes made with the TV remote or the Bose app show up in Home within a second.

Tip: put it in its own room (or rename the service type) so "turn off all the lights" doesn't mute your TV.

## Install (on the Homebridge Mac mini)

```bash
cd homebridge-bose-soundbar
npm install
npm run build
sudo npm link          # or: cd ~/.homebridge && npm install /path/to/homebridge-bose-soundbar
```

Restart Homebridge, then configure it in the Homebridge UI (Plugins → Bose Smart Soundbar), or add to `config.json`:

```json
{
  "platform": "BoseSoundbar",
  "email": "you@example.com",
  "password": "your-bose-password",
  "devices": [
    { "name": "Soundbar", "host": "192.168.1.50", "maxVolume": 70 }
  ]
}
```

Find the IP in your router or in the Bose app (Settings → Technical info). Give it a DHCP reservation.

## Test before wiring into Homebridge

```bash
BOSE_EMAIL=you@example.com BOSE_PASSWORD='...' node dist/cli.js 192.168.1.50          # read volume
BOSE_EMAIL=you@example.com BOSE_PASSWORD='...' node dist/cli.js 192.168.1.50 25       # set 25
BOSE_EMAIL=you@example.com BOSE_PASSWORD='...' node dist/cli.js 192.168.1.50 mute
```

Add `DEBUG=1` to see every message.

## How it works

1. **Login** – Azure AD B2C sign-in (the same pages the Bose app uses), then the Azure `id_token` is exchanged at `id.api.bose.io` for a Bose JWT. Tokens are cached in `~/.homebridge/bose-soundbar-tokens.json` (mode 600) and refreshed ~5 min before expiry; the password is only used again if the refresh token is rejected.
2. **Control** – `wss://<ip>:8082/?product=Madrid-iOS:…`, subprotocol `eco2`, self-signed cert. Each request carries the JWT in its header. The plugin subscribes to `/audio/volume` and uses `GET`/`PUT /audio/volume` with `{ "value": n }` or `{ "muted": bool }`.
3. Reconnects with backoff (5 s → 60 s), pings every 30 s, and shows "No Response" in Home while the soundbar is unreachable.

Protocol and login flow are ported from [pybose](https://github.com/cavefire/pybose) (MIT). This is an unofficial, reverse-engineered API: a Bose login-page change can break the **first** login; the cached refresh path keeps working through most of those.

## Troubleshooting

- **"Bose sign-in page changed (no csrf/tx found)"** – Bose changed their login HTML. Check pybose for an updated flow.
- **"Password rejected by Bose"** – check the credentials; accounts using "Sign in with Apple/Google" need a Bose password set first.
- **"Soundbar never sent its device ID"** – run the CLI with `DEBUG=1`, copy the GUID from the `device` field, and set `deviceId` in the config.
- **401 on every request** – the soundbar must be set up under the same Bose account you log in with.

## Disclaimer

This is an unofficial project and is not affiliated with or endorsed by Bose. It uses an undocumented API that Bose could change at any time.

## License

MIT — see [LICENSE](LICENSE).
