# Codex

T3 Code runs OpenAI's Codex CLI on your environment and uses the CLI's own sign-in.

## Set up Codex

Click **Set up** next to Codex on the Welcome page, or **Add provider → Codex → Sign in to Codex** in **Settings → Providers**. T3 Code installs the Codex CLI if it is missing, then signs you in.

- **Same computer**: OpenAI's sign-in page opens in your browser. Sign in with your ChatGPT account and T3 Code updates.
- **Another device**: T3 Code shows a code. Open the link, enter the code, and sign in. The first time, turn on device code sign-in in your ChatGPT security settings.
- **API key**: Pick **API key** as the sign-in method and paste your key.
- **Your own login**: You can also run `codex login` on the environment's machine. To use a custom binary or `CODEX_HOME`, add a Codex instance with **Configure manually**. See [provider setup](./install.md#providers).

If provider status checks time out on a slower machine, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` in the server environment and restart. See [Provider check timeouts](./install.md#provider-check-timeouts).

## Use multiple accounts

Open **Settings → Providers**, select Codex, and click **Add account** to sign into additional Codex CLI subscriptions without creating folders by hand. Choose a profile sharing mode:

- **Share skills, settings & thread history** (default): creates a managed shadow home with its own file-based `auth.json` (forcing file credential storage so an inherited OS keyring setting cannot collide) while sharing sessions, skills, plugins, and config from your primary `CODEX_HOME`.
- **Isolated profile**: creates a clean managed `CODEX_HOME` with its own sign-in and native session history.

You can also configure custom directories manually with **CODEX_HOME path** and **Shadow home path**:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | CODEX_HOME path | Shadow home path    |
| -------------- | --------------- | ------------------- |
| Codex Work     | `~/.codex`      | _(leave empty)_     |
| Codex Personal | `~/.codex`      | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its CODEX_HOME path and Shadow home path fields are highlighted](./images/provider-instance-card.webp)

- Keep manual shadow directories fresh—don't copy your full Codex home into them, and use file-based credential storage (`auth.json`; see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage)).
- Removing a managed account in **Settings → Providers** permanently deletes its managed sign-in folder (and any isolated native history stored there).
- To switch accounts mid-thread, pick another Codex account from the model picker, use **Switch provider account** in the command palette, or opt into automatic failover under **Settings → Providers → Advanced → Account limit failover** (off / **Manual only** by default).

## Custom API

To route Codex through an OpenAI Responses-compatible API gateway, vendor endpoint, or local router instead of an OpenAI login, open **Settings → Providers → Add provider → Codex → Custom API**.

- Enter a display name, choose a profile sharing mode (**Share skills & history** or **Isolated profile**), and enter your Base URL (`POST /v1/responses` compatible; Chat Completions-only endpoints are not supported by Codex) and API key.
- Click **Fetch models** to load models from the endpoint, or add model IDs manually, then choose your default model.
- Click **Test connection** to verify reachability, credentials, API format, and the chosen model from the server before saving.
- Custom API providers do not require an OpenAI sign-in, hide OpenAI-only options (Fast/Ultrafast speeds, Daybreak, ChatGPT usage links, and subscription limits), and track token usage only on **Usage** (without cost estimates).
- To move a thread between this provider and a subscription account, pick the other one in the model picker. It gets the conversation as a [portable handoff](./portable-handoffs.md). Automatic failover never moves a thread to or from a custom API.

## Connect a ChatGPT account

T3 Code can also run its own Codex runtime on a ChatGPT account connection. Open **Settings → Providers → Add provider → Codex** and choose **Connect a ChatGPT account instead**. Connections you made earlier keep working as before.

- **Usage limits**: T3 Code cannot show 5-hour and weekly limits for this connection. **Manage usage** opens shared usage and credits in ChatGPT. Use a Codex CLI subscription sign-in to see limits in T3 Code.
- **Remote sign-in**: If sign-in doesn't return automatically, paste the full `localhost` redirect URL into the sign-in panel.
- **Speed options**: Fast and Ultrafast speeds are not available on this connection. Use the Codex CLI sign-in for them.
- **Use existing CLI** on the connection's settings switches it to the Codex CLI.
- Disconnecting stops running threads while preserving history.

## Features and options

- Choose **Persistent** under **Reasoning** in the model picker to let Codex work longer on a task. This can use up your limits faster. Choose another level to turn it off. Only models and accounts that offer Persistent show it.
- **Image generation**: Supported when your Codex version, model, and account allow it. If disabled in Codex config, add `-c features.image_generation=true` to the instance's **Launch arguments** (applies to new sessions).
- **Async questions**: Codex can ask a question while continuing to work; answer in the question panel (steers the active turn or starts a new one) or dismiss it without sending.
- **App access approvals**: Respond to external app access requests directly in chat (one-time, session, or permanent depending on the tool).
- **MCP OAuth sign-in**: Open **Settings → Tools**, select **Sign in** next to the server, approve in your browser, and paste the final redirect URL into **Finish sign-in** (requires provider management permission).
- **Daybreak**: Models with cyber access programs show a **Cyber Access** option (`Standard` or `Daybreak`, initialized from `daybreak = true` in `config.toml`).
- **Usage limits**: Limit stops display the exhausted window, reset time, and (on workspace plans) whether credits or spend limits need adjustment.
- **Feedback to OpenAI**: Send `/feedback <description>` in an existing Codex thread to upload conversation and Codex logs to OpenAI.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—T3 Code's built-in preview browser uses its own separate session.
