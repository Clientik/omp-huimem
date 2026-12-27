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

Open OMP in the project root, choose English or Russian and type **`/huimem`**. **Enable with auto learning** saves context and reviews messages with the current model. Reviews use extra turns. The budget is checked between reviews, not during them.

Prefer to review messages yourself? Choose **Enable memory only**. The curator may still ask the model for draft suggestions. **Skip** leaves the project untouched.

Setup adds missing starter files, excludes local history from Git and turns off native OMP memory for this project where possible. You can skip the project map.

## Work as usual

Relevant records return automatically. The footer shows review progress and flags issues. Open **`/huimem`** to inspect a source or follow a recommendation. Under **More**, change the language, check attachments or [transfer history](docs/GUIDE.md#transfer) by private Git snapshot or scheduled SSH sync. Sharing a past image with the model requires your approval.

History stays in `.memory/runtime/`. Review project files before sharing them. With a cloud model, context and messages selected for review reach that provider. Personal memory is a separate opt-in. A matching quote shows where a claim came from, not that it is true.

[Guide & reference](docs/GUIDE.md) · [Architecture](docs/LAYERS.md) · [Validation](docs/VALIDATION.md) · [Releases](https://github.com/Clientik/omp-huimem/releases) · [License](LICENSE) · [Notices](THIRD_PARTY_NOTICES.md)
