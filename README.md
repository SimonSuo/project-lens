# Project Lens · 代码导读
AI Coding 的代码，人读的懂么？需要人通过AI 来快速的理解代码结构和用途。人对代码参与的角度也不再是写代码和运行代码，理解代码才是新的重点。
Project Lens 是一个 VS Code 扩展，帮助研发人员接手陌生代码库。打开文件后，侧栏显示它在项目中的位置和可跳转的源码依据。阅读时可以深入当前函数和变量，也可以选中一段文章查看它在全文中的作用。默认在本地分析，AI 解读按工作区启用。

## 安装与试用

需要 VS Code 1.95 或更新版本。Python 导读需要可运行的 `python3`，只用 Python 标准库。建议使用 Python 3.11 或更新版本解析现代语法。如果 VS Code 找不到解释器，在设置项 `projectLens.pythonPath` 中填写可执行文件的绝对路径。见 `package.json`。

1. 在 VS Code 扩展视图的 **⋯** 菜单选择 **从 VSIX 安装**。选中现有的 `.vsix` 文件，也可以[从源码打包](#从源码开发)。
2. 打开待阅读的本地项目文件夹。
3. 点击活动栏的 **代码导读**，或在命令面板运行 `Project Lens: 打开代码导读`。
4. 打开一个 Python 文件。侧栏显示模块位置、核心符号和已识别的调用关系。点击行号可跳回源码。

用 oMLX 核对一次跨文件调用。打开 `omlx/scheduler.py`，在「谁调用它」中找到 `EngineCore._step_burst`。点击链接查看 `self.scheduler.step()` 的调用位置。验证用例见 `test/integration.js`。 [oMLX 仓库](https://github.com/jundot/omlx)

## 支持范围

| 阅读对象 | 侧栏内容 | 依据与限制 |
| --- | --- | --- |
| Python 文件 | 模块职责、调用方、被调用方、项目内导入和相关测试 | 用抽象语法树（AST）构建项目级索引。可识别直接调用、导入，以及部分可从构造器或类型注解推断的实例方法。动态派发和运行时注入可能缺失。按路径推断的职责以源码为准。见 `src/index_python.py`、`src/analysis.js`。 |
| Python 函数和变量 | 函数文档、关联调用、返回位置和关键变量。选中变量可查看参数或赋值来源、读写位置和它参与的判断 | 光标在函数内停留约 1.8 秒后更新。保存 Python 文件后，插件更新项目索引。见 `src/focus.js`、`src/focus_python.py`。 |
| 其他代码文件 | 文件路径和可跳转的文档符号。下方列出的语言还支持随光标查看方法、变量声明和引用 | 符号和引用取决于 VS Code 语言服务。见 `src/focus-cpp.js`、`src/extension.js`。 |
| 文章和纯文本 | 选中一句或一段，查看所属章节、重复文字和本地初判。启用 AI 后可进一步查看该段的作用、信息价值和略读会漏掉的内容 | 支持纯文本、Markdown（含 MDX）、reStructuredText、AsciiDoc、Org 和 LaTeX。清除选区会收起导读，切换选区会取消旧请求。见 `src/text-guide.js`、`src/extension.js`。 |

方法与变量导读所用的语言服务如下。语言服务返回的声明和引用可跳回对应位置。见 `src/focus-cpp.js`。

| 语言 | VS Code 语言服务 |
| --- | --- |
| JavaScript、TypeScript（含 JSX、TSX） | VS Code 内置服务 |
| C++ | clangd 或 Microsoft C/C++ |
| Objective-C、Objective-C++ | clangd |
| Rust | rust-analyzer |
| Go | Go 扩展和 gopls |
| Java | Language Support for Java |
| Lua | Lua Language Server（`sumneko.lua`） |

## 启用 AI 解读

受信任的工作区启用模型后，打开已保存的 Python 文件可获取文件级解读。支持的代码还可获取方法与变量解读。在工作区内选中已保存文章的段落时，插件启动文章的 AI 解读。见 `src/extension.js`。

- 使用个人 ChatGPT 订阅时，点击 **Continue with ChatGPT**。在浏览器完成登录和用量授权。返回 VS Code 后选择模型并确认启用。如果模型选择框已关闭，点击侧栏的 **选择 ChatGPT 模型** 继续。可用模型以实际账号为准。点击侧栏的 **管理用量** 可查看订阅用量。见 `src/extension.js`。 [OpenAI 订阅授权条件](https://developers.openai.com/siwc/quickstart)
- 使用 OpenAI API 时，在侧栏菜单选择 **连接或配置 OpenAI API**。输入 API Key 和模型 ID。默认模型是 `gpt-6.2-sol`，也可填写 API 项目可用且支持 Responses API 结构化输出的模型。API 用量单独计费。见 `src/openai.js`。 [OpenAI 计费说明](https://help.openai.com/en/articles/9039756-managing-billing-for-chatgpt-and-the-api-platform)
- 使用 VS Code 提供的模型时，运行 `Project Lens: 使用 VS Code 提供的 AI 模型`。从列表中选择模型。见 `src/extension.js`。

切换到新工作区时，可按提示启用已保存的 ChatGPT 账号和模型。通过侧栏菜单的 **关闭 AI 解读** 可停用当前工作区的 AI。见 `src/extension.js`。

订阅授权采用 OpenAI 的本地客户端流程。商业发布或远程托管时，参阅 OpenAI 的接入条件。 [订阅授权概览](https://developers.openai.com/siwc/token-sharing-open-source)

### 发送给模型的内容

| 场景 | 发送内容 |
| --- | --- |
| 文件或方法解读 | 相对路径、用于解释当前范围的源码节选，以及可用的符号或调用信息。方法解读可附带变量读写位置。 |
| 文章解读 | 选区、相对路径和相关文本节选，例如所属标题或重复段落。长选区取首尾。 |

未保存内容保留本地导读。单独打开工作区外的文章也可以进行本地选区分析。插件用 VS Code SecretStorage 保存授权令牌和 API Key。见 `src/openai.js`、`src/text-guide.js`、`src/chatgpt-sessions.js`、`src/extension.js`。

## 从源码开发

从本仓库根目录运行 `npm test`，验证调用索引、变量导读和模拟 AI 请求。OAuth 测试会在本机回环地址开启临时端口。见 `package.json`、`test/chatgpt.test.js`。

安装 VS Code 的 `code` 命令后，用扩展开发宿主打开待阅读的仓库。把示例路径替换为实际目录。

```sh
code --extensionDevelopmentPath="$PWD" "/path/to/repository"
```

在仓库根目录运行以下命令生成 `.vsix` 文件。 [VS Code 打包说明](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#packaging-extensions)

```sh
npx @vscode/vsce package --no-dependencies
```
