<p align="center">
  <img src="docs/assets/huimem.png" alt="huimem" width="260">
</p>
<h1 align="center">omp-huimem</h1>
<p align="center">
  <strong>English</strong> · <a href="docs/i18n/README.ru.md">Русский</a> · <a href="docs/i18n/README.zh-CN.md">简体中文</a>
</p>

Project memory for [oh-my-pi (OMP)](https://github.com/can1357/oh-my-pi). Start a new session and ask *“Why did we choose this database?”* The agent can find the original decision, quote its source and flag changes since then. No separate model or memory server required.

## Get started

Install the current `main` branch once for your OMP profile:

```sh
omp plugin install github:Clientik/omp-huimem#main
```

Open OMP in the project root and type **`/huimem`**. This is the only menu you need.

- **Enable with auto learning** (recommended): save project context and periodically review saved messages with the current model. Reviews use extra turns. The session budget is checked between reviews, not a hard spending cap.
- **Enable memory only**: save and recall without automatic history review. The curator can still ask the same model for draft suggestions.
- **Skip**: leave the project untouched.

Setup adds missing starter files, excludes local history from Git and turns off native OMP memory for this project where possible. The optional project map starts as an editable request. Skip it or press Enter to send it.

## Work as usual

Relevant records return automatically. The footer shows review progress. Reopen the menu to see **What was saved**, review a backlog under **Auto learning**, or disable project memory without deleting it. **More** contains diagnostics and advanced settings.

History stays in `.memory/runtime/`. Review project files before sharing them. With a cloud model, context and messages selected for review reach that provider. Personal memory is a separate opt-in. A matching quote shows where a claim came from, not that it is true.

[Guide & reference](docs/GUIDE.md) · [Architecture](docs/LAYERS.md) · [Validation](docs/VALIDATION.md) · [Releases](https://github.com/Clientik/omp-huimem/releases) · [License](LICENSE) · [Notices](THIRD_PARTY_NOTICES.md)
