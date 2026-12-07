# opencode-qdiv0-provider

OpenCode V2 server plugin that registers the qdiv0 provider and loads its model
catalog from the live qdiv0 API. Models added upstream appear after one refresh
interval (default 60 s), without a plugin update.

## Requirements

- OpenCode 2.4.x (verified against @opencode/plugin 2.4.5)
- A qdiv0 account key (tk_...)

## Enable

Install the plugin from GitHub with the OpenCode CLI:

~~~sh
opencode plugin add github:cristian055/opencode-qdiv0-provider#main
~~~

Or add the entry to plugins in your global opencode.json(c):

~~~jsonc
{
  "plugins": [
    "github:cristian055/opencode-qdiv0-provider#main"
  ]
}
~~~

With options (object form):

~~~jsonc
{
  "plugins": [
    {
      "package": "github:cristian055/opencode-qdiv0-provider#main",
      "options": {
        "baseURL": "https://api.qdiv0.com/v1",
        "refreshMs": 60000
      }
    }
  ]
}
~~~

Restart OpenCode after editing the config by hand. The CLI registers the entry
with no restart.

### Local development

Point the plugin entry at the checkout directory instead of GitHub:

~~~jsonc
{
  "plugins": [
    "/Users/usuario/orca/projects/opencode-qdiv0-provider"
  ]
}
~~~

A local plugin path must point to the directory. This directory contains
package.json with an exports entry for server.js.

## API key

Set QDIV0_API_KEY in the environment of the OpenCode server:

~~~sh
export QDIV0_API_KEY="tk_..."
~~~

If the environment variable is absent, the plugin tries a literal
settings.apiKey on the existing qdiv0 provider. Values shaped like {env:...} or
{file:...} are ignored because the plugin cannot resolve them. Without a key the
plugin still publishes the baked snapshot.

## Behavior

- Existing qdiv0 provider: replaces its model inventory in place with
  editor.models.set. Keeps name, activation, package, baseURL and auth settings.
- Missing qdiv0 provider: adds it with activation enabled, package
  @opencode/ai/providers/openai-compatible and baseURL
  https://api.qdiv0.com/v1.
- Every successful refresh calls ctx.provider.reload, so new upstream models
  appear without restarting OpenCode. A failed refresh keeps the last known-good
  inventory instead of replacing it with the snapshot.
- If the first fetch fails, the baked snapshot is used. The snapshot contains the
  16 models from the pi provider snapshot.
- Model ids match the existing static config: tier and vendor prefixes are
  stripped (unlimited:qwen/qwen4-35b becomes qwen4-35b) while modelID keeps the
  upstream id. A collision keeps the full upstream id. Unlimited models get the
  (unlimited) name suffix.
- The vision override ids from the pi provider are preserved, unlimited tier
  costs zero, context defaults to 131072 and max output tokens to 16384.
- Unlimited models expose low, medium and high reasoning variants.

## Development

~~~sh
npm install
npm test
node --check server.js && node --check catalog.js && node --check snapshot.js
~~~

@opencode/plugin is a dev dependency only. The runtime files import nothing
outside this package.

## Files

- server.js: plugin entry (default export with id and setup), provider
  registration, refresh timer and cleanup.
- catalog.js: fetch, pure mapping function and snapshot fallback.
- snapshot.js: baked catalog and credit prices.
- test/catalog.test.js and test/plugin.test.js: node:test suites.

This plugin changes the model inventory of the qdiv0 provider only. It does not
modify credentials or other providers.
