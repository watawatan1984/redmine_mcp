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

Redmine を Cloudflare Access で守っている場合は、Access の **サービストークン** を2つの環境変数で渡します。サービストークンは、人のログインの代わりにプログラムが Access を通るための ID とパスワードの組です。変数名は karumi の `.ai/redmine.sh` と同じです (karumi の `.env.ai` をこのサーバーが読むわけではありません)。

詳しい設定手順は、下の「[Cloudflare Access の設定と運用](#cloudflare-access-の設定と運用)」にまとめてあります。

```sh
export REDMINE_URL=https://redmine.example.com   # Access 越しの URL
export REDMINE_API_KEY=…
export CF_ACCESS_CLIENT_ID=….access
export CF_ACCESS_CLIENT_SECRET=…
```

すべてのリクエストに `CF-Access-Client-Id` と `CF-Access-Client-Secret` のヘッダーが付きます。

Access 以外のプロキシなどで別のヘッダーが必要なときは `REDMINE_EXTRA_HEADERS` に JSON で書きます。`X-Redmine-API-Key`・`Host`・`Content-Type` など、このサーバーが自分で付けるヘッダーは指定できません。`User-Agent` は指定すると既定の `redmine-mcp/バージョン` の代わりに使われます。

追加ヘッダーの値も秘密として扱います。起動時のログにはヘッダー名だけを出し、値はエラーやツールの出力から消します。設定の間違いを知らせるときも、値は表示しません。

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

Cloudflare Access を使うときは `env` に2行足します。

```json
      "env": {
        "REDMINE_URL": "${REDMINE_URL}",
        "REDMINE_API_KEY": "${REDMINE_API_KEY}",
        "CF_ACCESS_CLIENT_ID": "${CF_ACCESS_CLIENT_ID}",
        "CF_ACCESS_CLIENT_SECRET": "${CF_ACCESS_CLIENT_SECRET}"
      }
```

Access を使わない場合は、この2行を入れないでください。参照先の環境変数が無いと Claude Code が警告を出します。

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

Cloudflare Access を使うときは `env_vars = ["REDMINE_URL", "REDMINE_API_KEY", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"]` にします。

設定ファイルに直接書く場合は `env_vars` の代わりに `env = { REDMINE_URL = "https://redmine.example.com", REDMINE_API_KEY = "ここにキー" }` です。

## Cloudflare Access の設定と運用

Redmine が Cloudflare Access の後ろにあるときの手順です。Access を使っていなければ読み飛ばしてください。

画面の名前は、Cloudflare の公式ドキュメント (2026年12月に確認) と同じ英語表示のものです。ダッシュボードを日本語表示にしていると名前が違うことがあります。

### 0. 前提

- Redmine が Cloudflare 経由で公開されていること (Cloudflare Tunnel など)
- その URL に Access のアプリケーションが設定されていて、ブラウザで開くと Access のログイン画面が出ること

まだ Access のアプリケーションが無い場合は、ダッシュボードの **Zero Trust** > **Access controls** > **Applications** で **Create new application** > **Self-hosted and private** > **Add public hostname** と進み、Redmine のドメインを選んで作ります。詳しくは公式の「[Publish a self-hosted application to the Internet](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)」を見てください。

### 1. サービストークンを作る

1. [Cloudflare ダッシュボード](https://dash.cloudflare.com/) で **Zero Trust** > **Access controls** > **Service credentials** > **Service Tokens** を開く
2. **Create Service Token** を押す
3. 名前を付ける (例: `redmine-mcp`)。ログで見分けたり、このトークンだけ止めたりするときに使います
4. **Service Token Duration** で有効期間を選ぶ (期限が切れると使えなくなります。後で延長できます)
5. **Generate token** を押す
6. 表示された **Client ID** と **Client Secret** を控える

**Client Secret が表示されるのはこの1回だけです。** なくした場合は作り直すか、後で書く「シークレットの交換」で新しくするしかありません。Client ID は `….access` で終わる文字列です。

控える場所は、次の手順 3 で作る秘密のファイルにしてください。チャットやメモアプリ、Git の管理下には置かないでください。

### 2. Redmine のアプリケーションでそのトークンを通す

トークンを作っただけでは Access を通れません。「このトークンなら通す」という **Service Auth** のポリシーを、Redmine のアプリケーションに付けます。

1. **Zero Trust** > **Access controls** > **Policies** で **Add a policy** を押す
2. 名前を付ける (例: `redmine-mcp service token`)
3. **Action** を **Service Auth** にする (**Allow** にすると、トークンを送ってもログイン画面に回されます)
4. ルールの **Include** で、セレクターに **Service Token** を選び、値に手順 1 のトークンを選ぶ
5. 保存する
6. **Access controls** > **Applications** で Redmine のアプリケーションを開いて編集し、ポリシーの欄にいま作ったポリシーを追加して保存する

Service Auth のポリシーが効くのはトークン付きのリクエストだけです。人がブラウザでログインするための既存のポリシー (Allow) は消さずに残してください。

### 3. 値を秘密のファイルに入れる (Linux・macOS・WSL)

シェルの設定ファイルに直接書くより、自分だけが読めるファイルに分けておくと安全です。

```sh
mkdir -p ~/.config/redmine-mcp
touch ~/.config/redmine-mcp/env
chmod 600 ~/.config/redmine-mcp/env    # 自分だけが読み書きできるようにする
nano ~/.config/redmine-mcp/env          # エディタは何でも構いません
```

中身はこの4行です (`…` を実際の値に置き換えます)。

```sh
export REDMINE_URL=https://redmine.example.com
export REDMINE_API_KEY=…
export CF_ACCESS_CLIENT_ID=….access
export CF_ACCESS_CLIENT_SECRET=…
```

`~/.bashrc` (zsh なら `~/.zshrc`) の最後に1行足して、ターミナルを開き直します。

```sh
[ -f ~/.config/redmine-mcp/env ] && . ~/.config/redmine-mcp/env
```

そのあと、上の「Claude Code」「Codex」の設定をします。Access を使うときの書き方もそこにあります。

### 4. つながるか確かめる

まず curl で、Access と Redmine の両方を通れるかを見ます。値は画面に出ません。

```sh
curl -s -o /dev/null -D - \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "X-Redmine-API-Key: $REDMINE_API_KEY" \
  "$REDMINE_URL/users/current.json" | grep -iE '^HTTP|^location|^www-authenticate|^content-type'
```

| 出てきた行 | 意味 | 直すところ |
| --- | --- | --- |
| `HTTP/… 200` | 通っています | なし |
| `302` と `location: https://….cloudflareaccess.com/…` | Access がトークンを受け付けず、ログイン画面に回した | 手順 2 のポリシー (Action が Service Auth か、トークンが選ばれているか、アプリに付いているか)、トークンの値と期限 |
| `401` と `www-authenticate: Basic realm="Redmine API"` | Access は通ったが、Redmine の APIキーが違う | `REDMINE_API_KEY` |
| `403` と `content-type: application/json` | Access は通ったが、Redmine が断った | Redmine の 管理 > 設定 > API で「RESTによるWebサービスを有効にする」がオンか |
| `401` か `403` で、上の2つに当てはまらない | Access (Cloudflare) がトークンを拒否した | 手順 2 のポリシー、トークンの値と期限。それでも直らなければ Cloudflare の WAF やボット対策 |
| 何も出ない | つながっていない | `REDMINE_URL` のつづり、ネットワーク |

2026年10月5日以降に作られた Cloudflare の組織では、トークンが通らないときは必ず 401 か 403 になり、ログイン画面への転送 (302) にはなりません (Strict service token authentication が常にオンのため)。それより前の組織では 302 になることがあります。どちらでもこのサーバーはエラーの文面で見分けて知らせます。

curl で 200 になったら、Claude Code なら `/mcp` で redmine がつながっているかを見て、「Redmine の接続を確認して」と頼むと `redmine_get_current_user` が自分のユーザー情報を返します。Codex でも同じように頼めます。

### 5. 運用

**期限切れに気づけるようにする**

ダッシュボードの **Notifications** で **Add** を押し、**Expiring Access Service Token** を選んで保存します。期限の1週間前に通知が来ます。

**期限を延ばす**

**Service Tokens** の一覧で、そのトークンの refresh (更新) を実行するか、**Edit** で期間を選び直して保存します。期限は「今から、設定した期間」に延びます (前の期限に足されるわけではありません)。Client ID と Client Secret は変わらないので、こちらの設定は触らなくて大丈夫です。

**シークレットを新しくする (定期的な交換)**

トークンの **Rotate secret** を押すと、Client ID はそのままで Client Secret だけが新しくなります。古いシークレットをどれだけ使えるようにしておくか (1時間〜30日) を選べるので、その間に次の順で入れ替えます。

1. 新しい Client Secret を控える
2. `~/.config/redmine-mcp/env` の `CF_ACCESS_CLIENT_SECRET` を書き換える
3. ターミナルを開き直し、Claude Code・Codex を起動し直す (このサーバーは起動したときの環境変数を使うので、起動し直すまで古い値のままです)
4. 手順 4 の curl で 200 になるのを確かめる

**漏れた・漏れたかもしれないとき**

すぐに **Rotate secret** で **Revoke immediately** を選び、古いシークレットをその場で使えなくします。そのあと上の 1〜4 で新しい値に入れ替えます。一時的に止めたいだけなら、トークンを無効 (disable) にする方法もあります。

Redmine の APIキーが漏れたときは、Redmine の 個人設定 にある「APIアクセスキー」の「リセット」で作り直し、`REDMINE_API_KEY` を書き換えて同じように起動し直します。

**使わなくなったとき**

**Service Tokens** でトークンを削除します。そのトークンを使っていたものはすべて Access を通れなくなります。

参考にした公式ドキュメント:

- [Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
- [Authenticate coding agents](https://developers.cloudflare.com/cloudflare-one/access-controls/authenticate-agents/)
- [Manage Access policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/policy-management/)
- [Publish a self-hosted application to the Internet](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)

## うまくつながらないとき

エラーの文面に原因と確認する場所が入ります。よくあるもの:

- **Cloudflare Access のログイン画面へ転送:** サービストークンが設定されていないか、違う。「[つながるか確かめる](#4-つながるか確かめる)」の表を見てください
- **Redmine に届く前に Cloudflare が拒否:** トークンが Access のポリシーで許可されていないか、期限切れか、WAF やボット対策で止められている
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
