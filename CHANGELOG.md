# Changelog

## 2.1.0

### Added
- Convert binary P6 PPM screenshots to PNG, including sample scaling and 16-bit input, without requiring an external executable.

### Fixed
- Send QMP click presses and releases in separate batches; recover from lost replies without replaying presses.
- Serialize mouse requests by VM identity so concurrent operations cannot interrupt a click.
- Preserve whitespace-valued PPM samples and validate the raster length before encoding.

### Performance
- Cache QMP absolute-pointer probes for 30 seconds and invalidate them on input failure.
- Avoid display probing when QMP input does not require it.

### Maintenance
- Refresh runtime and development dependencies, and retain Node.js 18 runtime compatibility checks.
- Update MCP server version metadata to match the package.

Thanks to @UniqueDing for the original screenshot and input contributions (#1, #2, #3).
