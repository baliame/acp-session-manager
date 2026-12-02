# ACP Session Manager

An independent per-user daemon and stdio connector for ACP. It catalogs sessions it creates or explicitly registers and can restart supported workers when needed. The ACP agent owns transcripts and execution state. The session manager does not read agent databases or depend on Pi. Clients and agents can still connect directly.

## Run

With Node 22.19+ (Windows reference: 24.11.1):

```sh
npm ci --ignore-scripts
npm run check
npm run build
node dist/cli.js connect --config C:/private/session-manager.json
```

The package exposes the `acp-session-manager` executable. Configure its `connect --config …` command (or the explicit Node invocation above) as an ACP client endpoint. It reuses or starts the user's daemon. To see daemon diagnostics, run `serve --config …` separately. The transport is loopback-only, authenticated, and rejects browser Origin headers.

If upgrading from `pi-acp-hub`, change only the executable or script path in your launcher. **Keep the same absolute `--config` path** to reuse the existing daemon and session catalog. The Windows state directory still uses `AppData/Local/pi-acp-hub`, and the old ACP profile method names are retained for client compatibility. New config files can use any filename.

```json
{
  "profiles": [{
    "id": "default-agent", "version": 2, "default": true,
    "command": "C:/agents/my-acp-agent.exe",
    "args": []
  }]
}
```

Profiles select v1 or the pinned v2 draft; no translation is performed. Multiple profiles may share a version. An ordinary ACP `session/new` uses that version's default. Clients can discover eligible profiles via `_org.pi-acp.hub/list_profiles` and select a profile with `_meta["org.pi-acp.hub/profile"]` on `session/new`. Catalog listing never starts a profile. Omit `retireMs` to keep a worker resident; opt-in retirement requires a compatible safe-idle receipt and confirmed exit. The Pi Durable worker is one compatible profile, not a dependency.

## Existing-session registration

A profile can set `registrationTokenFile` to an operator-provisioned, user-private file with a high-entropy secret. An `attach` profile uses a trusted connector to an existing endpoint; the manager will not terminate the underlying owner. Omit the token file to disable registration for that profile. A compatible endpoint must list the existing session over ACP. The CLI (or a trusted caller using `POST /register` with the profile grant as Bearer authorization and JSON `{ "profile", "sessionId" }`) verifies and registers the reference:

```sh
node dist/cli.js register --config C:/private/session-manager.json --profile example --session existing-id --grant-file C:/private/register-token.txt
```

The local endpoint descriptor is in the daemon's private state directory. Keep the general daemon token separate from registration grants; do not share the descriptor with unrelated agents. Registration does not supply a launch command, run a prompt, or transfer ownership. It cannot restore a session the backend does not support loading. An unpublished creation whose outcome is uncertain is not repeated automatically; inspect the downstream and explicitly register a verified existing ID if needed.

## Managed frontend extensions

The session manager advertises extension-manager mediation. A compatible client selects an explicit launch profile or saved session route before requesting its manifest. Only the two documented management requests are proxied; artifact reads stay scoped to the current offer and connection. The session manager validates managed admissions against the selected profile, never grants trust and stores no artifacts. Ordinary ACP clients and worker-free catalog listing remain unchanged.

## Optional Windows bundle

The coordination checkout can assemble a pinned Windows x64 bundle containing this component, Tailless and the Pi Durable harness. Run `runtime\node.exe setup.mjs --workspace C:\project` from a fresh extraction. Setup creates per-user demo configuration and prints a launcher using `session-manager/dist/cli.js`. To keep an existing catalog, edit your current launcher instead of using a newly generated manager config.

Not a public multi-tenant host. A workspace directory is not a security sandbox. Client filesystem/terminal delegation, draft shared-session controls, arbitrary custom forwarding, and cross-version translation are not implemented.
