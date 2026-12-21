# redmine_mcp

Claude Code や Codex から Redmine の課題を読んだり、作ったり、更新したりするための MCP サーバーです。stdio で動きます。

APIキーは環境変数で渡すので、チャットに貼る必要はありません。

## できること

| ツール | 内容 |
| --- | --- |
| `redmine_get_current_user` | 接続と認証の確認 (APIキーのユーザー情報。キー自体は返しません) |
| `redmine_list_projects` | プロジェクト一覧 |
| `redmine_get_metadata` | トラッカー・ステータス・優先度の名前とID |
| `redmine_list_project_members` | プロジェクトのメンバー (担当者にできる人とグループ) |
| `redmine_list_issues` | 課題一覧。プロジェクト、ステータス (`open` / `closed` / `all` / 名前)、担当者 (`me` / ID / 名前)、トラッカー、件名の一部、更新日で絞り込み。最大100件ずつ、`next_offset` で続きを取得 |
| `redmine_get_issue` | 課題の詳細。既定でコメントと変更履歴も含む |
| `redmine_create_issue` | 課題の作成 |
| `redmine_update_issue` | 課題の更新。`notes` を付けるとコメントも同時に残る。`null` で担当者や期日を空にできる |
| `redmine_add_comment` | コメントの追加 |

プロジェクト、トラッカー、ステータス、優先度、担当者は ID でも名前でも指定できます。名前が見つからないときや複数当てはまるときは、使える候補を返して何も書き込みません。

Redmine は権限やワークフローで許されない項目を、エラーにせず黙って無視します。そのため作成・更新の後に保存された値を読み直し、反映されなかった項目は `warnings` に入れて返します。

課題の削除はできません (ツールを用意していません)。

## 必要なもの

- Node.js 22 以降
- Redmine の 管理 > 設定 > API で「RESTによるWebサービスを有効にする」がオン
- APIキー (Redmine の 個人設定 の右側にある「APIアクセスキー」の「表示」)

APIキーの持ち主の権限で動きます。読むだけでよい場合は、閲覧だけできるユーザーのキーを使うと安全です。

## インストール

```sh
git clone https://github.com/watawatan1984/redmine_mcp.git
cd redmine_mcp
npm ci
npm run build
```

`dist/index.js` が起動するファイルです。以下の例の `/path/to/redmine_mcp` は clone した場所に読み替えてください。

## 設定

| 環境変数 | 必須 | 内容 |
| --- | --- | --- |
| `REDMINE_URL` | はい | Redmine のトップのURL。例: `https://redmine.example.com`、サブディレクトリなら `https://example.com/redmine` |
| `REDMINE_API_KEY` | はい | APIアクセスキー |
| `REDMINE_TIMEOUT_MS` | いいえ | 1回のリクエストの待ち時間 (ミリ秒)。既定 30000 |
| `CF_ACCESS_CLIENT_ID` | いいえ | Cloudflare Access のサービストークンの Client ID (`….access`)。`CF_ACCESS_CLIENT_SECRET` と2つそろえて設定 |
| `CF_ACCESS_CLIENT_SECRET` | いいえ | Cloudflare Access のサービストークンの Client Secret |
| `REDMINE_EXTRA_HEADERS` | いいえ | ほかに付けたいヘッダーを JSON で。例: `{"X-Proxy-Token":"…"}` |

どちらかが無いと、起動時にすぐ止まって理由を表示します。キーが間違っているときは、最初のツール呼び出しで 401 のエラーを返します (Redmine は間違ったキーでも公開プロジェクトなら匿名で読めてしまうので、起動後に一度キーを確認しています)。

### Cloudflare Access の後ろにある Redmine

Redmine を Cloudflare Access で守っている場合は、サービストークンを2つの環境変数で渡します (karumi の `.ai/redmine.sh` と同じ名前です)。

```sh
export REDMINE_URL=https://redmine.example.com   # Access 越しの URL
export REDMINE_API_KEY=…
export CF_ACCESS_CLIENT_ID=….access
export CF_ACCESS_CLIENT_SECRET=…
```

すべてのリクエストに `CF-Access-Client-Id` と `CF-Access-Client-Secret` のヘッダーが付きます。Access のアプリケーションには、そのサービストークンを許可する「Service Auth」のポリシーが必要です。

Access 以外のプロキシなどで別のヘッダーが必要なときは `REDMINE_EXTRA_HEADERS` に JSON で書きます。`X-Redmine-API-Key`・`Host`・`Content-Type` など、このサーバーが自分で付けるヘッダーは指定できません。`User-Agent` は指定すると既定の `redmine-mcp/バージョン` の代わりに使われます。

追加ヘッダーの値も秘密として扱います。起動時のログにはヘッダー名だけを出し、値はエラーやツールの出力から消します。設定の間違いを知らせるときも、値は表示しません。

以下の Claude Code と Codex の設定では、`env` や `env_vars` に `CF_ACCESS_CLIENT_ID` と `CF_ACCESS_CLIENT_SECRET` も足してください。

### Claude Code

キーをファイルに書かずに済むのは、プロジェクトの `.mcp.json` で環境変数を参照する方法です。

```json
{
  "mcpServers": {
    "redmine": {
      "command": "node",
      "args": ["/path/to/redmine_mcp/dist/index.js"],
      "env": {
        "REDMINE_URL": "${REDMINE_URL}",
        "REDMINE_API_KEY": "${REDMINE_API_KEY}"
      }
    }
  }
}
```

シェルの設定 (`~/.bashrc` など) で `REDMINE_URL` と `REDMINE_API_KEY` を export してから `claude` を起動します。

コマンド1つで登録することもできます。この場合キーは `~/.claude.json` にそのまま保存されます。

```sh
claude mcp add redmine --scope user \
  -e REDMINE_URL=https://redmine.example.com \
  -e REDMINE_API_KEY=ここにキー \
  -- node /path/to/redmine_mcp/dist/index.js
```

確認は `claude mcp list`、Claude Code の中では `/mcp` です。

### Codex

`~/.codex/config.toml` に書きます。`env_vars` は、Codex を起動したシェルの環境変数を名前で受け渡すので、キーを設定ファイルに書かずに済みます。

```toml
[mcp_servers.redmine]
command = "node"
args = ["/path/to/redmine_mcp/dist/index.js"]
env_vars = ["REDMINE_URL", "REDMINE_API_KEY"]
```

設定ファイルに直接書く場合は `env_vars` の代わりに `env = { REDMINE_URL = "https://redmine.example.com", REDMINE_API_KEY = "ここにキー" }` です。

## うまくつながらないとき

エラーの文面に原因と確認する場所が入ります。よくあるもの:

- **Cloudflare Access のログイン画面へ転送:** サービストークンが設定されていないか、違う。`CF_ACCESS_CLIENT_ID` と `CF_ACCESS_CLIENT_SECRET` を確認
- **Redmine に届く前に Cloudflare が拒否:** トークンが Access のポリシーで許可されていないか、WAF やボット対策で止められている
- **401:** キーが違う、または REST API がオフ
- **403:** そのユーザーに権限がない
- **リダイレクト:** `http://` で設定していて `https://` に転送されている、など。安全のため転送には従わないので、`REDMINE_URL` を転送先に合わせてください (転送に従うと、POST が GET に変わって書き込みが消えたり、キーが別のホストに送られたりするためです)
- **JSON ではない応答:** `REDMINE_URL` が Redmine のトップを指していない
- **証明書のエラー:** 社内CAや自己署名の証明書なら、CA 証明書のファイルを `NODE_EXTRA_CA_CERTS` に設定
- **社内プロキシ経由:** Node.js は `HTTPS_PROXY` を既定では使いません。`NODE_USE_ENV_PROXY=1` も設定してください (この変数に対応した新しめの Node.js が必要です)

キーと追加ヘッダーの値はヘッダーでだけ送り、URL・ログ・ツールの出力には出しません。

## 開発

```sh
npm test            # ビルドしてから全テスト (Redmine の代わりにテスト用の偽サーバーを使う)
npm run typecheck
```

本物の Redmine での確認もできます。**課題を作成・更新するので、テスト用のプロジェクトで実行してください。**

```sh
REDMINE_URL=... REDMINE_API_KEY=... REDMINE_TEST_PROJECT=<プロジェクト識別子> npm run test:real
```

CI では公式の Docker イメージ `redmine:6` を立ち上げて、この確認も毎回実行しています。
