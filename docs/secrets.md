# Private input

How passwords, codes and API keys get from you to a website or service without the assistant seeing them. The idea comes from the secret request card in [T3 Code](https://github.com/pingdotgg/t3code/blob/main/docs/user/secrets.md).

## Setup

1. **Use the Docker image.** Code that the assistant runs locally then has its own user and can't read the bot's memory or environment. Outside of Docker, private input stays off.
2. **Set `PUBLIC_URL`** to an https address that leads to port `3001` of the container, for example `https://michal.example.com`. Whoever ends the https connection can read what you enter, so prefer one of these:
   - [Tailscale Serve](https://tailscale.com/kb/1312/serve) on the same machine. The address then only works on devices in your tailnet, so your phone has to be in it.
   - A reverse proxy such as Caddy on the same machine.
   - Cloudflare Tunnel works too, but Cloudflare can then read the values in transit.

   Turn off logging of request bodies in the proxy. Never make port `3000` public.
3. **Use a private chat** with the bot as `OWNER_CHAT_ID`. Telegram doesn't offer these forms in groups.
4. **To save values, set `SECRETS_KEY`** to the output of `openssl rand -base64 32`. Keep a copy somewhere safe and never in the database. With another key, saved values can't be read anymore and have to be entered again.
5. Restart. The log says `Private input is on.`, or why it isn't.

There is nothing to set up at BotFather.

## What happens

1. The assistant calls a tool. The bot reads the destination from the browser or the request itself, writes down exactly what it is going to do, and pauses the run like for any approval.
2. Telegram shows a message with **Enter securely** and **Deny**. The link contains a random ID and nothing else.
3. The page sends Telegram's proof of who opened it. The bot checks the signature with the bot token, that it was you, that the app was opened after the request, and that the proof wasn't used for another form. It then gives out a nonce for this form.
4. You send the form. The bot marks it as used, keeps the values in memory for at most 2 minutes, and resumes the run.
5. The tool looks everything up again. Only if the call, session, address, fields and action are exactly what you saw, it takes the values, once. Otherwise they are thrown away.

A restart, shutdown, denial, cancelled task or 5 minutes without an answer closes the form. The run is told that nothing was entered.

## What it protects from

| Threat | Protection |
| --- | --- |
| The model, its provider, the chat and the stored history see a value | Values never enter a message, tool input or result. The paused run in the database doesn't have them |
| Someone else opens the form, or sends it again | Signed by Telegram, only the owner, only fresh, one nonce, used once, also when sent twice at the same time |
| Another website sends the form for you | Only requests from the page itself, only JSON, no cookies |
| A website's text makes the assistant ask for a password | The form shows the real address, taken from the browser and not from the page. **Check it before you type** |
| The page changes or redirects while you type | The values only go into the very elements that were looked up, and a new page doesn't have them |
| A form sends its fields elsewhere or into the address | Refused. Forms with GET are switched to POST |
| Embedded pages from other sites, pages without https | Refused |
| The page repeats the value | Hidden in snapshots, titles, addresses, errors and approval messages, in the usual encodings and when spread out. If in doubt, the whole text is left out |
| Screenshots | Refused while a value is on the page. Fields are covered afterwards |
| An API redirects, or answers with the key | Not followed. The key is hidden in the answer |
| Code that the assistant writes | Has no function to get a value, runs as another user, and in E2B on another machine |
| A copy of the database | Saved values are encrypted with AES-256-GCM and a key that isn't in the database. A row can't be moved to another site or server |
| Debug logging | Private input stays off while `DEBUG` for Playwright, `PWDEBUG` or `BUN_CONFIG_VERBOSE_FETCH` is on |

After a value was entered in an isolated browser session, every click, entry and address in it still needs your approval, like before. The main browser keeps the sign-in afterwards, and keeps its usual rules: anything that could commit you asks, and so does opening another site while the current one has cookies.

## What it doesn't protect from

- **The website itself.** Once it has a value, its scripts and everyone it works with can do what they want with it, also show it in a form that isn't recognized, such as a picture or a code of its own. Only enter something on addresses you trust.
- **A wrong but honest-looking purpose.** The reason on the form is the assistant's own words. The address and the action are not.
- **The server.** Whoever is root on it, or can read the bot's memory or environment, has the values, the bot token and `SECRETS_KEY`. JavaScript can't erase a value from memory, so parts can stay there for a while, or in swap.
- **The bot token.** With it, someone can forge Telegram's proof. They would still need the random ID of an open form.
- **Your phone, Telegram and the proxy.** The page is shown by Telegram's app, and the proxy decrypts the connection.
- **What a login gives access to.** The assistant sees the pages behind it, only without the value.
- **A page that shows a value after the main browser restarted.** It remembers sign-ins, not the values, so it can't hide them anymore. Sites rarely show a password again.
- **What you send in the chat.** Don't send passwords there.
- **Backups.** A removed value can stay in a backup of the database, encrypted. Change it at the service if that matters.

## What doesn't work

- Embedded login or payment forms from another address, such as Stripe or "Sign in with" pop-ups inside a page
- Forms that send their fields to another address
- Codes with one box for each digit
- Values shorter than 4 characters, such as a CVV, because they can't be recognized in the page's text
- Passkeys, security keys and CAPTCHAs
- Keys that belong into an address, such as `?api_key=`, and services that sign their requests, such as AWS
- Group chats, and running without Docker

For these, do the step yourself.
