# Changelog

## 2.1.0

### Added
- MCP tool annotations, structured result metadata, a stdio protocol smoke test and CLI version output.
- Optional server-side read-only mode and a VM UUID allowlist.
- Convert binary P6 PPM screenshots to PNG, including sample scaling and 16-bit input, without requiring an external executable.

### Fixed
- Send QMP click presses and releases in separate batches; recover from lost replies without replaying presses.
- Serialize mouse requests by VM identity so concurrent operations cannot interrupt a click.
- Preserve whitespace-valued PPM samples and validate the raster length before encoding.

### Security
- Enforce advertised MCP input schemas without coercion; reject unsafe domain and snapshot identifiers.
- Resolve and pin a unique VM UUID and connection for each call, refusing ambiguous or missing domains.
- Stage transfers from a verified open descriptor in a private directory, preventing path-swap races.
- Bound decoded screenshot dimensions and file reads; refuse insecure artifact directories and symlink outputs.
- Harden QMP event and response validation; isolate persistent SPICE helper frames, cancellation and errors.
- Verify native SPICE agent connectivity and preserve UUID and connection identity for graphics-FD sessions.
- Share a bounded pointer lock with drag/drop and reject duplicate physical keyboard aliases.

### Performance
- Cache QMP absolute-pointer probes for 30 seconds and invalidate them on input failure.
- Avoid display probing when QMP input does not require it.

### Maintenance
- Refresh runtime and development dependencies, and retain Node.js 18 runtime compatibility checks.
- Update MCP server version metadata to match the package.

Thanks to @UniqueDing for the original screenshot and input contributions (#1, #2, #3).
