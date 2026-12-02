# Environment setup

For the checkout-based examples, run `npm install` and `npm run build` first. Prepare the local `.env` using the [Yahoo setup instructions](../README.md#set-up-a-yahoo-app-password). Replace each `/absolute/path/to/yahoo-mail-mcp` below with the path on the machine that runs the server. On Windows, use absolute paths such as `C:/Tools/yahoo-mail-mcp`. If a GUI cannot find `node`, set `command` to the absolute path of the Node executable.

## Local stdio JSON

Merge the `yahoo-mail` entry into the host's `mcpServers` object.

```json
{
  "mcpServers": {
    "yahoo-mail": {
      "command": "node",
      "args": [
        "/absolute/path/to/yahoo-mail-mcp/dist/index.js",
        "--env-file",
        "/absolute/path/to/yahoo-mail-mcp/.env"
      ]
    }
  }
}
```

### T3 Code

In the environment where the checkout and env file live, add a stdio MCP server named `yahoo-mail` using the `command` and `args` above. To configure it through T3's agent tools, call `t3_mcp_server_update` with this payload.

```json
{
  "name": "yahoo-mail",
  "server": {
    "command": "node",
    "args": [
      "/absolute/path/to/yahoo-mail-mcp/dist/index.js",
      "--env-file",
      "/absolute/path/to/yahoo-mail-mcp/.env"
    ]
  }
}
```

### Claude Code

Put the local stdio JSON in the project's `.mcp.json`, or run the following command and check `/mcp` in Claude Code. Copy the skill directory to `~/.claude/skills/yahoo-mail` for user-level discovery. [Claude Code MCP docs](https://code.claude.com/docs/en/mcp) · [Claude Code skills docs](https://code.claude.com/docs/en/skills)

```sh
claude mcp add --transport stdio yahoo-mail -- node "/absolute/path/to/yahoo-mail-mcp/dist/index.js" --env-file "/absolute/path/to/yahoo-mail-mcp/.env"
```

### Claude Desktop

In **Settings → Developer → Edit Config**, merge the local stdio JSON into `claude_desktop_config.json`. On Windows the path is `%APPDATA%/Claude/claude_desktop_config.json`. On macOS it is `~/Library/Application Support/Claude/claude_desktop_config.json`. Restart Claude Desktop. [MCP guide for Claude Desktop](https://py.sdk.modelcontextprotocol.io/get-started/real-host/)

### Cursor

Put the local stdio JSON in the project's `.cursor/mcp.json` or your user-level `~/.cursor/mcp.json`. [Cursor MCP docs](https://cursor.com/docs/context/mcp)

### Google Antigravity and Gemini CLI

In Antigravity IDE, open the MCP Servers panel and edit `mcp_config.json` through the raw configuration option. For Antigravity App or CLI, use `~/.gemini/config/mcp_config.json` or the workspace `.agents/mcp_config.json`. Merge the local stdio JSON into the chosen file. Copy the skill directory to the workspace's `.agents/skills/yahoo-mail`. [Antigravity MCP docs](https://antigravity.google/docs/mcp/) · [Antigravity skill discovery](https://antigravity.google/docs/customization-discovery)

In Gemini CLI, merge the same JSON into `~/.gemini/settings.json` or the project's `.gemini/settings.json`. Run `/mcp` to check the connection. Copy the skill directory to `~/.gemini/skills/yahoo-mail` or the project's `.gemini/skills/yahoo-mail`. [Gemini CLI MCP docs](https://geminicli.com/docs/tools/mcp-server/) · [Gemini CLI skills docs](https://geminicli.com/docs/cli/skills/)

## Codex

Add the following to `~/.codex/config.toml`. Copy the skill directory to `~/.agents/skills/yahoo-mail` or the repository's `.agents/skills/yahoo-mail`. [Codex MCP docs](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Codex skill discovery](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)

```toml
[mcp_servers.yahoo-mail]
command = "node"
args = ["/absolute/path/to/yahoo-mail-mcp/dist/index.js", "--env-file", "/absolute/path/to/yahoo-mail-mcp/.env"]
```

## Remote or Docker Streamable HTTP

Generate a random token, for example with the command below, and store it as `YAHOO_MCP_AUTH_TOKEN` in the server's env file. To run locally with HTTP, start the server and point clients to `http://127.0.0.1:3333/mcp`.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
node dist/index.js --transport http --env-file /absolute/path/to/yahoo-mail-mcp/.env
```

Pull the rolling `master` build from GHCR for Linux on amd64 or arm64. To pin a released version, replace `:latest` with its version tag, such as `:0.1.0`. The first run command uses stdio. The second runs the HTTP server and publishes it to the Docker host's loopback interface. [Docker run docs](https://docs.docker.com/reference/cli/docker/container/run/)

```sh
docker pull ghcr.io/auda29/yahoo-mail-mcp:latest
docker run --rm -i --env-file .env ghcr.io/auda29/yahoo-mail-mcp:latest
docker run --rm --env-file .env -p 127.0.0.1:3333:3333 ghcr.io/auda29/yahoo-mail-mcp:latest node dist/index.js --transport http --host 0.0.0.0 --port 3333
```

If the package is private, sign in to `ghcr.io` with an account that can read it before pulling. [GHCR authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)

For a local build, run `docker build -t yahoo-mail-mcp .` in the checkout and use `yahoo-mail-mcp` in the run commands.

Use an HTTPS reverse proxy or a private tunnel for access from another machine. Forward `/mcp` and its Authorization header. For a loopback upstream, set the forwarded Host to the loopback address, such as `127.0.0.1:3333`. Set any mounted attachment directory to be writable by the container's `node` user.

For browser clients, set `YAHOO_MCP_ALLOWED_ORIGINS` to the exact client origins, for example `https://client.example.org,http://localhost:5173`. On Docker's `0.0.0.0` binding, every supplied origin requires an explicit entry. Native clients that omit `Origin` need only the Bearer token. Set `YAHOO_ATTACHMENT_DIR` to the path inside the container to enable server-side attachment saves.

For T3 Code, supply the remote server as `{"url":"https://mail-mcp.example.org/mcp","headers":{"Authorization":"Bearer ${YAHOO_MCP_AUTH_TOKEN}"}}` in the `server` field of `t3_mcp_server_update`. Set the token in the T3 environment, or use a T3 secret reference with the `Bearer ` prefix.

For Codex, use the following in place of its stdio configuration. Export the token into the environment running Codex. [Codex MCP docs](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

```toml
[mcp_servers.yahoo-mail]
url = "https://mail-mcp.example.org/mcp"
bearer_token_env_var = "YAHOO_MCP_AUTH_TOKEN"
```

## Shell or skill-only

Run `npm link` in the built checkout so `yahoo-mail-cli` is on PATH. Give the agent access to the full `skills/yahoo-mail` directory and set `YAHOO_ENV_FILE` in its shell environment or pass `--env-file` when invoking the CLI.

You can also install the prebuilt npm tarball with `npm install -g ./yahoo-mail-mcp-<version>.tgz` and extract `yahoo-mail-skill.zip` or `yahoo-mail-skill.tar.gz` into your agent's skill directory. `SHA256SUMS.txt` covers all three downloads. [GitHub Releases](https://github.com/Auda29/yahoo-mail-mcp/releases/tag/latest)

```sh
yahoo-mail-cli --env-file /absolute/path/to/yahoo-mail-mcp/.env doctor
yahoo-mail-cli --env-file /absolute/path/to/yahoo-mail-mcp/.env search --query "project update"
```
