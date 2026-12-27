<p align="center">
  <img src="../assets/huimem.png" alt="huimem" width="260">
</p>
<h1 align="center">omp-huimem</h1>
<p align="center">
  <a href="../../README.md">English</a> · <a href="README.ru.md">Русский</a> · <strong>简体中文</strong>
</p>

[oh-my-pi (OMP)](https://github.com/can1357/oh-my-pi) 的项目记忆插件。在新会话中问一句「当初为什么选择这个数据库？」智能体就能查找相关决策、引用原文，并在依据发生变化时提醒你。无需额外的模型或记忆服务器。

## 开始使用

从 `main` 分支安装到当前 OMP 用户配置，只需执行一次：

```sh
omp plugin install github:Clientik/omp-huimem#main
```

在项目根目录启动 OMP，选择英语或俄语，然后输入 **`/huimem`**。选择 **Enable with auto learning**，即可保存上下文并定期使用当前模型回顾消息。回顾需要额外的模型轮次。预算只在两次回顾之间检查，并非硬性费用上限。

想自己决定何时回顾？选择 **Enable memory only**。整理器仍可能请求模型生成候选记录。选择 **Skip** 则不会改动项目。

启用时，插件会补充缺失的初始文件，将本地历史加入 `.gitignore`，并在可以安全修改配置时仅为当前项目关闭 OMP 内置记忆。可以跳过生成项目地图的步骤。

## 照常工作

智能体会自动获得相关记录。输入框下方会显示回顾进度和问题提示。打开 **`/huimem`** 查看来源或按建议处理问题。在 **More** 中可以切换语言、检查附件，或通过私有 Git 快照或定时 SSH 同步[传输历史记录](../GUIDE.md#transfer)。将以前的图片发送给模型前，插件会先征求你的同意。

历史保存在 `.memory/runtime/`。共享前请检查项目文件。如果使用云端模型，服务商会收到相关上下文和选中回顾的消息。个人记忆需要单独授权。引文能证明内容来源，不能保证推论正确。

[使用指南与参考](../GUIDE.md) · [架构](../LAYERS.md) · [验证](../VALIDATION.md) · [发布记录](https://github.com/Clientik/omp-huimem/releases) · [许可证](../../LICENSE) · [第三方声明](../../THIRD_PARTY_NOTICES.md)
