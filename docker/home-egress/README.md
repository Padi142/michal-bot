# Home connection for sandboxed MCP servers

Some sites (Alza, for example) block data-center IPs, including E2B's. With `manageMcpServers` action `home`, a sandboxed MCP server sends its web traffic out through the machine running this, such as the Pi at home. This only covers the domains the owner approved for that server.

```
MCP server in E2B ──HTTPS_PROXY──▶ cloudflared access tcp ──▶ Cloudflare Access ──▶ tunnel ──▶ home_proxy ──▶ alza.cz
   (sandbox)                         (service token)          (token required)      (this host)   (signed allowlist)
```

- **Cloudflare Access:** only the service token gets through.
- **The home proxy:** accepts only HTTP CONNECT, with credentials that the bot signed (`src/egress/grants.ts`). Each server's credentials carry its own domain list, so a sandbox can't widen it. Only public addresses on ports 80 and 443 are dialled, and traffic is capped per day.

## Set up

1. **Create the Cloudflare side.** You need a remotely managed tunnel with the ingress `<host>` → `tcp://proxy:1080`, a proxied CNAME for `<host>`, and an Access self-hosted app on `<host>` whose only policy is a Service Auth rule for a new service token.
2. **Build the proxy:** `bun build src/egress/home_proxy.ts --target bun --outfile docker/home-egress/home_proxy.js`
3. **Copy the files.** Put `compose.yaml` and `home_proxy.js` on the host, plus a `.env` with mode 600:
   ```
   TUNNEL_TOKEN=<the tunnel's token>
   HOME_EGRESS_SECRET=<openssl rand -base64 32>
   ```
4. **Start it:** `docker compose up -d`
5. **Give the bot the same values:**
   - `HOME_EGRESS_HOST=<host>`
   - `HOME_EGRESS_CLIENT_ID` and `HOME_EGRESS_CLIENT_SECRET`, from the service token
   - the same `HOME_EGRESS_SECRET`

The proxy logs every connection it opens or refuses as JSON (`docker compose logs proxy`).
