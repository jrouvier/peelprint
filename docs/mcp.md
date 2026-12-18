# MCP server

`mcp/` is an [MCP](https://modelcontextprotocol.io) server that lets an AI
assistant (Claude Desktop, Claude Code, any MCP client) design labels from
scratch, fill in existing templates, see the exact bitmap that would print,
save templates and queue labels. It talks to a running PeelPrint server over
the HTTP API. It is optional: it needs Node.js 22.7 or newer and a few npm
packages, which nobody else has to install; the PeelPrint server itself stays
Python standard library only.

It renders with the web app's own renderer on a native canvas
([@napi-rs/canvas](https://github.com/Brooooooklyn/canvas), prebuilt for macOS,
Linux x64 and arm64), with the bundled fonts. Text can differ from the
browser's rendering by the odd dot; barcodes, shapes and layout are the same
code. The preview it returns is exactly the bitmap it would print.

## Install

From a checkout of this repository (the MCP server uses `peelprint/static/`):

```sh
cd mcp
npm ci
node src/cli.js --help
```

Set `PEELPRINT_STATIC_DIR` if the frontend is somewhere else (for example
inside an installed wheel).

## Tools

| Tool | What it does |
|---|---|
| `get_format_guide` | The template format: units, coordinates, every object type and field, fonts, symbologies, variables, layout advice (no border, centre on the label), an example. Generated from the code. |
| `search_icons` | Find icons in the bundled [icon library](icons.md) by word or category. An icon object then needs only the name; the server fills in its outline. |
| `list_printers` | Printers, their resolution and label sizes, in design orientation with printable margins. |
| `list_templates`, `get_template` | Saved templates and their variables; `get_template` returns the `etag` needed to update one. |
| `preview_label` | Render a saved or inline template with values: the exact 1-bit bitmap as a PNG (plus an enlarged copy when it is small) and every issue and warning. |
| `save_template` | Create a template, or update one with the etag from `get_template`; a stale etag or an existing slug is refused, never overwritten. Validation errors come back as a list of paths and messages. |
| `queue_labels` | Queue one or many labels (slug or inline template, values, copies). Each is rendered first; labels with hard issues are refused with the reason. |
| `list_queue`, `remove_from_queue` | Look at and tidy the queue. |
| `print_label`, `print_queue` | Only with printing enabled: print now, with the same checks as the web app. `print_queue` prints one label size per call as one job, starting with the roll in the printer, and resumes with what is left after a failure. When the label size changes, both stop and tell the assistant to ask you to change the roll; it calls again with `label_roll_confirmed: true` once you confirm. |

There is no tool to delete templates or change printer settings.

## Settings

| Flag | Environment | Default | |
|---|---|---|---|
| `--url` | `PEELPRINT_URL` | `http://127.0.0.1:8080` | The PeelPrint server. Its host name must be one PeelPrint accepts (`localhost`, an IP address, its own name, or one in `allowed_hosts`). |
| | `PEELPRINT_USER`, `PEELPRINT_PASSWORD` | | PeelPrint's basic-auth credentials, if it has `auth` set. |
| `--allow-print` | `PEELPRINT_MCP_ALLOW_PRINT=1` | off | Register `print_label` and `print_queue`. Without it the assistant can only queue labels, and a person prints them. |
| `--http` | `PEELPRINT_MCP_TRANSPORT=http` | stdio | Serve Streamable HTTP instead of stdio. |
| `--host`, `--port` | `PEELPRINT_MCP_HOST`, `PEELPRINT_MCP_PORT` | `127.0.0.1`, `8765` | Where the HTTP transport listens; the endpoint is `/mcp`. |
| `--allowed-hosts` | `PEELPRINT_MCP_ALLOWED_HOSTS` | | Comma-separated host names the HTTP transport answers to besides localhost (DNS-rebinding defence). |
| | `PEELPRINT_MCP_TOKEN` | | Require `Authorization: Bearer <token>` on the HTTP transport. |

The MCP server sends requests the way a script does (JSON, no `Origin`), which
PeelPrint's CSRF check accepts.

## Claude Desktop and Claude Code (stdio)

Claude Desktop, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "peelprint": {
      "command": "node",
      "args": ["/path/to/peelprint/mcp/src/cli.js"],
      "env": { "PEELPRINT_URL": "http://labels.example.lan:8080" }
    }
  }
}
```

Claude Code:

```sh
claude mcp add peelprint --env PEELPRINT_URL=http://labels.example.lan:8080 \
  -- node /path/to/peelprint/mcp/src/cli.js
```

Add `"PEELPRINT_MCP_ALLOW_PRINT": "1"` (or `--allow-print`) to let the
assistant print as well as queue.

## Streamable HTTP, next to the PeelPrint server

```sh
PEELPRINT_URL=http://127.0.0.1:8080 PEELPRINT_MCP_TOKEN=$(openssl rand -hex 16) \
  node mcp/src/cli.js --http --port 8765
claude mcp add --transport http peelprint http://127.0.0.1:8765/mcp \
  --header "Authorization: Bearer <token>"
```

## Security

- **Anyone who can reach the MCP HTTP endpoint can do whatever it allows**:
  read templates, save templates, queue labels and, with `--allow-print`, print
  them. It listens on `127.0.0.1` by default. To serve other machines, bind it
  to a trusted interface and set `PEELPRINT_MCP_TOKEN`, or put it behind a
  reverse proxy with authentication, and list its public name in
  `--allowed-hosts`. Requests whose `Origin` is another site are refused.
- The stdio transport is only reachable by the program that started it.
- Leave printing off unless you want an assistant to use the printer
  unattended; queued labels wait for a person to press Print all.
- The MCP server has the same access to PeelPrint as any other API client; if
  PeelPrint uses basic auth, the credentials live in the MCP server's
  environment.

## Tests

The tests start a PeelPrint server and the fake printer themselves:

```sh
cd mcp && npm ci && npm test
```
