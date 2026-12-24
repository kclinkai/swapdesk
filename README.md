<p align="center">
  <img src="resources/icon.png" width="112" height="112" alt="SwapDesk app icon">
</p>

<h1 align="center">SwapDesk</h1>

<p align="center">
  <strong>Your Claude Code and Codex accounts, in one local workspace.</strong><br>
  Keep every sign-in separate, see what's left before you start, and continue the same conversation on another account.
</p>

<p align="center">
  <a href="https://github.com/kclinkai/swapdesk/releases/latest"><img alt="Download for macOS" src="https://img.shields.io/badge/Download_for_macOS-14b8a6?style=for-the-badge&logo=apple&logoColor=white"></a>
  &nbsp;
  <a href="https://swapdesk.app"><img alt="Visit swapdesk.app" src="https://img.shields.io/badge/swapdesk.app-111827?style=for-the-badge&logo=safari&logoColor=white"></a>
</p>

<p align="center">
  <img alt="Version 0.3.40" src="https://img.shields.io/badge/version-0.3.40-14b8a6?style=flat-square">
  <img alt="macOS 13+ on Apple Silicon" src="https://img.shields.io/badge/macOS-13%2B%20%C2%B7%20Apple%20Silicon-111827?style=flat-square&logo=apple">
  <img alt="Free" src="https://img.shields.io/badge/price-Free-16a34a?style=flat-square">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square"></a>
  <img alt="English, Simplified Chinese, Korean" src="https://img.shields.io/badge/languages-English%20%C2%B7%20%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87%20%C2%B7%20%ED%95%9C%EA%B5%AD%EC%96%B4-4b5563?style=flat-square">
</p>

<p align="center">
  <a href="https://swapdesk.app">Website</a> ·
  <a href="#install">Install</a> ·
  <a href="#features">Features</a> ·
  <a href="#privacy-and-data">Privacy</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="README.ko.md">한국어</a>
</p>

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/dashboard-light.png">
  <img alt="SwapDesk dashboard with four example accounts, remaining limits and reset times" src=".github/assets/dashboard-dark.png">
</picture>
<p align="center"><sub>Example data · four Claude Code and Codex accounts on one dashboard</sub></p>

---

## Why SwapDesk

If you work with more than one Claude Code or Codex account, a personal plan and a team seat or a few accounts for different clients, you know the routine. You sign out and sign back in, guess which account still has usage left, and lose track of the conversation you were in.

SwapDesk is a native macOS app that does the bookkeeping for you:

- **One profile per account.** Each account keeps its own official CLI sign-in in its own folder. Nothing is copied or merged.
- **Remaining limits at a glance.** The 5-hour, weekly and Fable limits with exact reset times, for every account, on one screen.
- **Continuity across accounts.** Accounts of the same provider share settings and conversations on your Mac, so you can move a session to another account and keep going.
- **Real cost insight.** Tokens and API-equivalent cost by project, account, model and day, read from the CLIs' own local records.

It is **free**, **open source (MIT)** and runs entirely on your Mac. There is no SwapDesk account to create and no SwapDesk cloud.

## Features

### Accounts: separate sign-ins, one place

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/accounts-light.png">
  <img alt="SwapDesk account list with Personal, Research, Studio and Side Projects accounts" src=".github/assets/accounts-dark.png">
</picture>

- Add a Claude Code or Codex account with a readable name. SwapDesk creates a dedicated account folder such as `~/.claude-personal` or `~/.codex-studio`.
- Sign-in is handled by the **official CLI** (**Sign in**). You can also add the CLI account you already use (**Add the original CLI account**).
- Before work starts or a reset credit is used, SwapDesk confirms that the live sign-in still matches the account you added. A different or unverified identity stops the request.
- **Remove from list** clears SwapDesk's own records for that account. The account folder, conversations and usage history stay on disk, and you can reconnect that folder from **Add account**. If it was the default terminal account, choose the next one or let them run the original CLI.

### Dashboard: know what's left before you start

- Remaining **5-hour**, **weekly** and **Fable** limits for every account, with reset dates in your local time zone.
- Click the **5 hours** or **Weekly** column header to sort by most or least remaining. Weekly also sorts by **Nearest weekly reset first**, so you can use the limit that is about to reset first.
- Filter by provider, connection status, automatic starts or low remaining limits, or search by name and email.
- **Ready to launch CLI** counts the accounts that meet the CLI, sign-in and provider requirements on this Mac. Click the number to show only those accounts.
- Readings come from the provider. An unavailable reading is shown as **Not checked** or **Check failed**, never as zero.

### Work sessions: continue the same conversation on another account

- Start the official CLI in a built-in terminal with **New work**, choosing the account and project folder.
- Accounts of the same provider share one conversation workspace on this Mac. **Switch to another account** moves your work to another account of the same provider and continues the same conversation.
- **Resume** reopens the most recent work for an account. **Quick jump** (`⌘K`) finds menus, accounts, sessions and recent projects.
- Conversations never move between Claude Code and Codex. If two copies of a history differ, SwapDesk stops and keeps both instead of merging them.

### Usage & costs: see where your tokens go

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/usage-light.png">
  <img alt="Seven days of example token usage and API-equivalent cost by project" src=".github/assets/usage-dark.png">
</picture>

- Reads the local usage records each CLI already writes, including work run outside SwapDesk and before you installed it.
- Break down by period, provider, account, project, model, device and conversation. See daily trends and compare up to six items side by side.
- Costs are **API-equivalent estimates** calculated with dated official API price tables or your own saved prices. Earlier price tables stay selectable. They are not your subscription fee or bill. Usage without a known price is shown as unknown, not $0.
- **Save CSV** exports up to 10,000 events. The CSV leaves out full paths and conversation IDs.

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/comparison-light.png">
  <img alt="Example projects compared by daily API-equivalent cost" src=".github/assets/comparison-dark.png">
</picture>

### Shared CLI settings and terminal integration

- **Shared CLI settings** set the model, reasoning level and other defaults once per provider. Individual accounts can keep exceptions. Project settings, command-line options and organization policies still take precedence.
- **Terminal integration** (zsh, bash and fish) makes plain `claude` and `codex` commands in new terminals use the default terminal account you choose in SwapDesk. CLIs that are already running keep their account.
- The Claude status line shows the current account and every reported limit with its reset time.
- **Turn off integration** restores ordinary CLI behavior at any time.

### Automatic starts and reset credits

- **Automatic starts** can send a short message right after a reset (Claude 5-hour, Codex weekly) to start the next usage window. The message uses your limits like any other. It runs only while SwapDesk is running and the Mac is awake. If the result of a send is uncertain, scheduling pauses instead of retrying blindly.
- **Reset credits** shows the confirmed Codex balance and lets you redeem a credit after you confirm it. An unconfirmed redemption stays pending and is retried with its original request key. Claude credits are recorded in SwapDesk and redeemed on the official usage page.

### Built for daily use

- **Codex conversation storage** shows how much disk space Codex conversations use, and lets you set retention and per-location automatic deletion (off by default).
- **Paired Macs** (optional, off by default): link Macs on your Tailscale network with a one-time code that expires after five minutes, then compare accounts, usage and running work across them.
- **Built-in help**: searchable, works offline and includes a glossary.
- **Three languages**: English, Simplified Chinese and Korean. Account names, conversations and CLI output are never translated.
- **Keyboard first**: Quick jump, page shortcuts, light and dark themes, and a screen-reader-friendly terminal option.
- **Automatic updates**: SwapDesk checks for and downloads new versions in the background and installs them only when you choose **Restart to update**. You can turn this off in Settings.

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/help-light.png">
  <img alt="SwapDesk built-in searchable help" src=".github/assets/help-dark.png">
</picture>

## Install

**Requirements**

- macOS 13 Ventura or later on Apple Silicon (M1 or newer)
- The official [Claude Code](https://code.claude.com/docs/en/setup) CLI, the [Codex](https://developers.openai.com/codex/cli/) CLI, or both, installed separately. Claude limits and automatic starts need Claude Code 2.1.273 or later
- An account for each provider you want to use

**Steps**

1. Download `SwapDesk-mac-arm64.zip` from the [latest release](https://github.com/kclinkai/swapdesk/releases/latest) or from [swapdesk.app](https://swapdesk.app).
2. Unzip it and move **SwapDesk.app** to your **Applications** folder.
3. Open SwapDesk. It finds compatible CLI installations automatically. To choose a specific executable, open **Settings → CLI connections**.

## Getting started

1. **Add an account.** Choose **Add account**, pick Claude Code or Codex, give it a name such as `personal` or `work`, and choose **Add account** at the bottom of the window.
2. **Sign in.** Choose **Sign in** and follow the official CLI, or connect the CLI account you already use.
3. **Start working.** Choose **New work**, check the account and project folder, then choose **Start work**.
4. **Use your own terminal** (optional). Open **Terminal integration**, pick your shell and turn it on. New terminals then run `claude` and `codex` with the default terminal account.

### Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘K` | Quick jump to menus, accounts, sessions and recent projects |
| `⌘Enter` | In Quick jump, prepare new work for the selected account or project |
| `⌘N` | New session |
| `⇧⌘R` | Refresh all accounts |
| `⌘1` – `⌘8` | Go to a page, in sidebar order |
| `⌘,` | Settings |

## Privacy and data

SwapDesk has no sign-up and no cloud service of its own. Everything it stores stays on your Mac unless you pair another Mac.

| Data | Where it lives | Notes |
| --- | --- | --- |
| Sign-in credentials | Each account's folder or Keychain | Managed by the official CLI. SwapDesk never copies or sends them, and it does not read the Claude sign-in token at all: Claude Code checks your limits with its own sign-in. SwapDesk compares the Codex sign-in file on this Mac only to notice when it changes. |
| Conversations and ordinary settings | One shared workspace per provider in `~/.swapdesk` | Shared by the accounts of that provider on this Mac. |
| Usage history | Local database in `~/.swapdesk` | Token counts, models, times, account and project names, IDs and working folders. No prompts, responses or credentials. |
| Paired Macs | Only Macs you approve | Account names and emails, usage, running work and historical usage records. No prompts, responses, credentials or remote control. |

SwapDesk only stops CLI processes it started, and it never changes your original CLI sign-in.

## FAQ

<details>
<summary><strong>Does SwapDesk increase or bypass usage limits?</strong></summary>

No. It shows the limits each provider reports and helps you choose an account. Every request still counts against that account's own plan.
</details>

<details>
<summary><strong>Are the costs on the Usage & costs page my actual bill?</strong></summary>

No. They are API-equivalent estimates based on official API prices. Subscription plans are billed differently.
</details>

<details>
<summary><strong>Can I continue a Claude conversation in Codex?</strong></summary>

No. Conversations continue only between accounts of the same provider.
</details>

<details>
<summary><strong>Will it change the CLI setup I already have?</strong></summary>

Your existing CLI sign-in is left as it is. You can connect it as an account, and terminal integration is optional. **Turn off integration** brings back ordinary CLI behavior at any time.
</details>

<details>
<summary><strong>How do I uninstall SwapDesk?</strong></summary>

1. End all work running in the app and in your terminals.
2. In **Terminal integration → Disconnect fully and prepare for removal**, review what is kept and where, then disconnect. Shared conversations and settings move to a `swapdesk-workspace-…` folder in each provider's default directory. Your account folders and sign-ins stay in place.
3. On the same screen, choose **Remove shell integration only**. It clears only the lines SwapDesk added to shell files such as `.zshrc`. Disconnecting alone leaves them there.
4. Quit SwapDesk and move the app to the Trash in Finder.

If you have not disconnected, do not delete `~/.swapdesk`. It holds the original conversations your accounts share.

To use SwapDesk again, open the app and choose **Reconnect to SwapDesk** on the same screen. Conversations you added while disconnected are kept.
</details>

<details>
<summary><strong>A CLI does not start after an app failure. What can I do?</strong></summary>

Run the official CLI directly through SwapDesk's helper:

```sh
~/.swapdesk/bin/swapdesk-native claude      # start Claude Code once with the original CLI account
~/.swapdesk/bin/swapdesk-native codex       # start Codex once with the original CLI account
~/.swapdesk/bin/swapdesk-native --disable   # keep new CLIs in native mode, even after restarts
```

Add `claude` or `codex` after `--disable` to change only one provider. If the helper itself fails, open a new terminal, run `type -a claude` or `type -a codex`, and run your official installation by its absolute path.
</details>

<details>
<summary><strong>Is SwapDesk made by Anthropic or OpenAI?</strong></summary>

No. SwapDesk is an independent project by KCLINKAI and is not affiliated with or endorsed by Anthropic or OpenAI.
</details>

## Build from source

You need macOS Command Line Tools, the Node.js version in [`.nvmrc`](.nvmrc) and the npm version in `packageManager` in [`package.json`](package.json). Build from a Git checkout: the build records the checked-out commit.

```bash
git clone https://github.com/kclinkai/swapdesk.git
cd swapdesk
nvm use        # or install the Node.js version from .nvmrc
npm ci
npm run build
npm start
```

Use `npm run dev` while developing. After changing source files, run `npm run build` again before `npm start`.

### Tests

```bash
npm test                 # unit and integration tests
npm run test:ui          # Electron UI scenarios (opens windows)
npm run test:ui -- --headless
```

- **Fixture tests** (`npm test`, `npm run test:ui`) use temporary app homes, sample data and a test-only CLI. They never contact a provider.
- **Native offline checks** (`npm run test:native:offline -- --codex <path> --claude <path>`) run your installed CLIs against synthetic history with provider traffic blocked.
- **Live provider behavior** (real sign-in, usage readings, paid turns, reset redemption and signed updates) needs a real account and a signed release, and none of the checks above cover it.

## License

SwapDesk is released under the [MIT License](LICENSE). Dependencies and fonts keep their own licenses, and binary distributions include their notices.

Claude and Claude Code are trademarks of Anthropic. Codex and ChatGPT are trademarks of OpenAI. SwapDesk is an independent project and is not affiliated with or endorsed by either company.

<p align="center">
  <a href="https://swapdesk.app">swapdesk.app</a> · Made by KCLINKAI
</p>
