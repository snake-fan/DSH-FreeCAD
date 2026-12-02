# Installed Desktop runtime probe

Build the plugin, then run against the installed macOS Desktop application:

```sh
pnpm build
node tests/desktop/run.mjs
```

An alternative application location can be passed as the first argument. The probe is pinned to the inspected DSH `0.2.2-rc.5` runtime and refuses a different release instead of treating it as verified.

The installed Electron executable runs in Node mode. A temporary module resolver binds the plugin's Host SDK imports to the application's packaged SDK, preserving Cordis singleton identity without copying packages or altering a profile. Five check groups cover official manifest compatibility and client injection entry points, SQLite transactions and reopen, native tool metadata persistence, SystemPrompt context containing current manual-save versions, and authenticated exact Connection routes alongside the shared API. Mutation checks include editor authorization and explicit current-version baselines.

The SQLite database lives in a temporary directory and is removed. The result is written to `.test-output/desktop-contract-latest.json`. No Desktop profile, credentials, application files, or session history are read or changed. These checks use a fake CAD service; they do not exercise the Desktop window, renderer, LLM, installation flow, or FreeCAD geometry.
