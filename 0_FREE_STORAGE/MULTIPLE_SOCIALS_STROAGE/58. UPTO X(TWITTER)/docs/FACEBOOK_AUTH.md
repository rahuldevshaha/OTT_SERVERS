# Facebook Login for FrameVault Studio

## Upgrade from v53

Keep the existing root `.env`, `outputs`, `bin` and any previously created `.private` directory. Copy the application files into the project root. The new service uses Node 24 and the existing dependencies. On a clean installation run `npm ci` first.

1. Open [Meta Apps](https://developers.facebook.com/apps/) and choose the app used with your Page. Find **App ID** and **App Secret** under app settings. Enter the secret only in the server's local `.env`.
2. Enable Facebook Login for the web. In the login settings check **Valid OAuth Redirect URIs**. The default callback on port 3002 is `http://localhost:3002/auth/facebook/callback`. Match the scheme, host, port and path exactly. If localhost is allowed automatically for your development app, use that address. If Meta requires HTTPS, see the origin section below.
3. Your account needs access to create content on the configured Page. In development, use an account with an appropriate app role. Allow `pages_show_list`, `pages_read_engagement` and `pages_manage_posts`. If using Facebook Login for Business, configure these permissions and a user access token and supply the configuration ID in `FACEBOOK_LOGIN_CONFIG_ID`.
4. Merge the following into the root `.env` once. Replace the three placeholders. Update existing entries in place. Keep the existing Page ID if correct. Remove the old `FACEBOOK_PAGE_ACCESS_TOKEN` lines. The managed service ignores those entries.

```dotenv
FACEBOOK_AUTH_ENABLED=true
FACEBOOK_APP_ID=<numeric app ID>
FACEBOOK_APP_SECRET=<app secret>
FACEBOOK_PAGE_ID=<numeric Page ID>
FACEBOOK_DIRECT_ENABLED=true
FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS=true
```

5. Restart once with `npx.cmd nodemon server.js` on Windows or `node server.js`. Open [the dashboard](http://localhost:3002/) on the computer running Node. Click **Connect Facebook**. Sign in on Facebook, grant the requested permissions and select the configured Page. Check the displayed Page name and click **Verify**. Connecting never publishes content or starts an upload.

The Page connection is shared by the PNG service and Facebook Direct when `FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS=true`. This also works with `FACEBOOK_UPLOAD_ENABLED=false`. To keep a separate Direct Page and manual Direct token, use `FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS=false`. Existing publish and audience settings are unchanged. Review them before uploading. To return to manual credentials, disable `FACEBOOK_AUTH_ENABLED`, configure a valid manual token and restart.

## What is saved

Node exchanges the one-time login code for a user token, requests a long-lived user token, then retrieves and verifies the selected Page token. The service checks the app, permissions, Page ID and content creation task. It keeps user tokens in memory for the exchange only. The Page token is encrypted with AES-256-GCM in `.private/facebook/`, using a key derived from the app secret. Keep the secret and credential files private. Anyone with both the secret and encrypted file can recover the token. Rotating the app secret requires reconnecting.

**Verify** checks with Meta immediately. The service also checks at startup and before use, caching a successful check for up to five minutes or the reported access deadline. Temporary network failures keep the encrypted file. Retry Verify when online. If the Page name is missing, confirm the Page ID and that you selected it in the login dialog.

**Reconnect** obtains fresh authorization without editing `.env` or restarting Node. A long-lived Page token can still become invalid. When Meta returns an authorization error such as 190/463, the app stops using the invalid token. No silent renewal is attempted after revocation. Reconnect and resubmit the MP4 if needed. Check your Page first if a previous request failed during publication. The app does not automatically resend a failed upload.

**Disconnect** forgets the local token. It does not delete posts or revoke the Meta app grant. Revoke any previously shared tokens in Meta account settings. Never include `.private` or `.env` in shared ZIPs, screenshots or logs.

## Origin and access

The managed login routes are for a single operator on the server computer. Use the identical origin to open the dashboard and receive the callback. For example, `127.0.0.1` and `localhost` are different hosts. With a different local port, update the registered callback to match `PORT`.

For HTTPS, use an access-controlled local TLS reverse proxy that forwards through loopback, preserves the original Host header and keeps authorization codes out of logs. Set `FACEBOOK_AUTH_ORIGIN` to the exact HTTPS origin without a path. Register the same origin followed by `/auth/facebook/callback`. Keep the dashboard private. The local checks cannot distinguish a public proxy's traffic from local traffic if the proxy connects over loopback. Facebook Login authorizes a Page. It does not restrict access to the entire studio.

If a login expires, start again in the same browser with cookies enabled. The state cookie lasts ten minutes and can be used once. Open the dashboard from the configured origin if a request returns 403.

## References

- [Meta manual login flow](https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow/)
- [Long-lived Page tokens](https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived/)
- [Facebook Pages API](https://developers.facebook.com/docs/pages-api/getting-started/)
