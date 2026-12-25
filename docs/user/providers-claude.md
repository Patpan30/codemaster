# Claude

T3 Code drives your Claude Code installation, login, skills, and plugins.

## Set up Claude Code

Click **Set up** next to Claude Code on the Welcome page, or open Claude Code in **Settings → Providers**. T3 Code installs Claude Code with Anthropic's installer if it is missing, then starts Claude Code's own sign-in.

- Sign-in happens at claude.ai in your browser. T3 Code never asks for your Claude password.
- **Another device**: claude.ai shows a code after you sign in. Paste it into T3 Code.
- **Sign-in method**: Choose **Claude subscription** or **Anthropic Console**.
- You can still run `claude auth login` yourself, or choose **Do it in a terminal instead**. See [provider setup](./install.md#providers).

## Multiple accounts and presets

Open **Settings → Providers**, select Claude, and click **Add account** to sign into a second Claude subscription without setting up folders by hand. Choose a profile sharing mode:

- **Share skills, settings & thread history** (default): keeps this account's sign-in credentials separate in a managed directory while linking skills, `CLAUDE.md`, `settings.json`, plugins, and native `projects/` history from your primary Claude config directory so existing threads can continue seamlessly between accounts.
- **Isolated profile**: creates a clean managed Claude config directory with its own sign-in, settings, skills, and native history.

Notes:

- User-scope MCP servers added with `claude mcp add -s user` are stored inside `.claude.json`, which stays private per account—re-add them or configure them in **Settings → Tools** so every account sees them.
- Shared profiles read `settings.json` from your primary Claude directory; if that file sets `env.ANTHROPIC_API_KEY`, `env.ANTHROPIC_AUTH_TOKEN`, or `apiKeyHelper`, those overrides apply to shared profiles too. Managed accounts automatically ignore ambient host `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, and `ANTHROPIC_AUTH_TOKEN` environment variables unless you set them explicitly on the instance.
- Removing an account in **Settings → Providers** permanently deletes its managed sign-in folder (and any isolated native history stored there).
- You can still point **CLAUDE_CONFIG_DIR path** to a custom directory manually (such as `~/.claude_personal`) or use **Environment variables** for API keys and endpoint overrides (not **Launch arguments**).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the server's home directory; other relative paths resolve from the thread's workspace.

## Compact long conversations

- **Auto-compact threshold**: Set **Auto-compact after** (`100000`–`1000000` tokens) in the Claude instance settings to trigger summarization earlier without changing the model's context window.
- **Background compaction** in **Settings → Labs** lets T3 prepare a summary on a copy of the conversation. Each summary [counts toward Claude usage](https://code.claude.com/docs/en/settings-reference#precomputecompactionenabled), even if you never use it. Set `"precomputeCompactionEnabled": false` in Claude's settings to skip background summaries while keeping automatic and manual compaction.
- **Manual compaction**: Send `/compact` in chat.
- **Idle compaction (>200k tokens)**: Configure **Settings → Providers → Advanced → Compact idle threads** (overridable per instance):
  - **When you return** (default): Shows a **Compact** chip next to Send once Claude's prompt cache expires (~1 hour on subscriptions, 5 min on API/Bedrock/Vertex). Click it to switch to **Keep** if you want full history.
  - **Before the cache expires (beta)**: Automatically sends `/compact` shortly before the cache expires while history is still cached (falls back to **When you return** if missed).
  - **Never**: Disables idle compaction prompts.
  - **Scheduled tasks**: A task that continues the same thread sends `/compact` right after its run when its next run comes after the cache expires. **Never** turns this off.

## Steering, usage limits, and tasks

- **Steering**: If Claude hasn't read your message and a shell command or subagent has been running for three seconds, T3 asks Claude to move that work to the background. Claude can then read your message while the work continues. Other tools may need to finish first. If Claude exits or drops the message, T3 queues it for the next turn.
- **Usage limits**: Mid-turn limit hits display the window and reset time; Claude holds the turn until reset, or you can stop and resume later.
- **Task lists**: Add `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` in the instance's **Environment → Variables** to show Claude's task list progress in web and desktop threads.
- **Auto mode**: Uses Claude Code's native auto mode (disabled if `disableAutoMode` is set in Claude's managed, user, or project settings). See [Permission modes](./permission-modes.md).

## Skills and MCP sign-in

- **Skills**: Loaded from `<CLAUDE_CONFIG_DIR>/skills`, the project's `.claude/skills` (config dir wins on name collisions), and enabled Claude plugins (e.g. `plugin:review`). Invoke via `$`. Send `disable-model-invocation` skills one per message.
- **MCP OAuth**: When a Claude MCP server needs sign-in, open **Settings → Tools**, select **Sign in** next to the server, approve in your browser, and paste the final redirect URL into T3 Code (**Finish sign-in**). Connectors added on `claude.ai` authenticate there instead.

## Claude in Chrome

When the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome) is installed in a common Chrome, Edge, Brave, or other Chromium browser profile on the machine that runs Claude, new Claude sessions start with Claude in Chrome on. Ask Claude to use your browser when a task needs your signed-in sites. Claude still uses T3 Code's own browser for normal preview work.

- You need a direct Anthropic `/login` plan. The extension must be on and signed in to the same Claude account. Claude Code keeps Chrome off for API keys, `setup-token`, Bedrock/Vertex, WSL, and organizations that block it. The first connection can ask you to restart your browser.
- T3 Code looks for the extension only on the machine that runs Claude. Claude Code picks the browser it connects to.
- If T3 Code does not find your browser profile, add `--chrome` to **Launch arguments**.
- To turn it off, add `--no-chrome` to **Launch arguments**. You can also set `CLAUDE_CODE_ENABLE_CFC=0` in the instance's **Environment → Variables** or in your user or managed Claude settings. Or turn off **Enabled by default** in Claude Code's `/chrome` menu.
- Turning off **Settings → Browser → Agent browser access** only stops T3 Code from turning it on automatically. Your explicit Claude in Chrome settings still apply. Project settings cannot turn it on.
- Claude acts on sites under your normal Claude permissions. Your permission mode and rules decide when it asks first.

## Custom API

To route Claude Code through an Anthropic Messages-compatible API gateway, vendor endpoint, or local router (such as OpenRouter or a self-hosted gateway) instead of an Anthropic subscription, open **Settings → Providers → Add provider → Claude → Custom API**.

- Enter a display name, choose a profile sharing mode (**Share skills & history** or **Isolated profile**), and enter your Base URL (`POST /v1/messages` compatible; a trailing `/v1` is normalized automatically) and API key.
- Click **Fetch models** to load models from the endpoint, or add model IDs manually. Pick a default model and, optionally, a **Background model** for built-in Explore subagents and summaries (defaults to your default model).
- Click **Test connection** to verify reachability, credentials, API format, and the chosen model from the server before saving.
- Custom API providers never fall back to an Anthropic OAuth login, and track token usage only on **Usage** (without cost estimates).
- To move a thread between this provider and a subscription account, pick the other one in the model picker. It gets the conversation as a [portable handoff](./portable-handoffs.md). Automatic failover never moves a thread to or from a custom API.
- Bedrock, Vertex, and other cloud settings from your shell or Claude settings don't apply here, and neither do extra headers set there. To send your own headers, add `ANTHROPIC_CUSTOM_HEADERS` to this provider's **Environment → Variables**.
- You can still configure a manual router instance with `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, an empty `ANTHROPIC_API_KEY`, and **Add custom model** in **Environment → Variables** if you prefer.
