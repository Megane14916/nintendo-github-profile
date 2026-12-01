# Nintendo Switch GitHub Presence Card

Nintendo Switch のオンライン状態やプレイ中のゲームを、GitHub プロフィールに埋め込める SVG カードとして表示します。
オフライン時は、定期更新で最後に確認したゲームも表示します。

- カードの掲載例 [Megane14916 の GitHub プロフィール](https://github.com/Megane14916)

![Nintendo Switch プレイ状況のカード例](https://nintendo-github-presence.yoanz.workers.dev/card.svg?style=default)

## 使用技術

| 領域 | 技術 |
| --- | --- |
| API・描画 | TypeScript、Hono、SVG |
| 取得元 | nxapi、nxapi-auth Presence API |
| 定期更新・保存 | Cloudflare Workers Cron Triggers、Workers KV |
| 開発・テスト | Wrangler、Vitest |

## システム構成

Cron が2分ごとにプレイ状況と画像を取得し、KV に保存します。カードを開くと、Worker が KV の内容を SVG にして返します。

```text
[Workers Cron] ──取得──▶ [自前 nxapi / nxapi-auth Presence API]
      │
      └──状態と画像を保存──▶ [Workers KV]
                                  │ 読み出し
                                  ▼
[GitHub プロフィール] ◀── SVG ── [Worker /card.svg]
```

## 開発環境構築

Node.js 22.12 以降を使用します。リポジトリ直下で実行してください（PowerShell）。

```powershell
npm ci
npm run dev -- --var PREVIEW_STATUS:playing
```

[ローカルのカード](http://localhost:8787/card.svg) でサンプルを確認できます。実データを使う場合は、次の節で取得元を設定してから `npm run refresh` でローカル KV を更新し、`npm run dev` で起動します。

## 環境変数

[`.dev.vars.example`](.dev.vars.example) を `.dev.vars` にコピーして設定します。

### nxapi-auth Presence API で接続する

1. nxapi-auth にサインインし、フレンドコードを入力して表示したい Nintendo Switch ユーザーを連携します。画面の案内に従って、本体のニックネームを使った確認を完了します。[nxapi-auth](https://nxapi-auth.fancy.org.uk/)
2. **Set up now** から Presence API を有効にします。表示されたサーバーアカウントからのフレンド申請を Switch 本体で承認し、そのアカウントにオンライン状況を公開します。[公式の設定手順](https://github.com/samuelthomas2774/nxapi/discussions/155#presence-api-using-nxapi-auth)
3. 発行された **JSON 用の Presence URL** をコピーします。URL を生成するときは Event stream をオフにします。

```dotenv
PRESENCE_SOURCE="nxapi-auth"
NXAPI_PRESENCE_URL="https://example.invalid/presence.json"
```

### 自前 nxapi で接続する

サブアカウントと表示対象のメインアカウントをフレンドにし、メインのオンライン状況をサブに公開します。nxapi CLI でサブを認証し、`npx --no-install nxapi nso friends` でメインの NSA ID を確認します。nxapi-auth で `Public` の OAuth クライアントを作り、`Client credentials` と `ca:gf ca:er ca:dr` を有効にします。[nxapi CLI の認証手順](https://github.com/samuelthomas2774/nxapi/blob/main/docs/cli.md#login-to-the-nintendo-switch-online-app) · [OAuth クライアント設定](https://github.com/samuelthomas2774/nxapi#nxapi-auth-authentication)

| 変数 | 値 |
| --- | --- |
| `PRESENCE_SOURCE` | `self` |
| `MAIN_NSA_ID` | メインアカウントの NSA ID |
| `NINTENDO_SESSION_TOKEN` | サブアカウントのセッショントークン |
| `NXAPI_AUTH_CLIENT_ID` | 発行された Client ID |
| `NXAPI_AUTH_CLIENT_SECRET` | Client Secret が発行された場合に設定 |

セッショントークンと Presence URL はローカルの設定ファイルか、本番の Worker Secret で管理します。

## テスト

```powershell
npm run check
npm test
```

## デプロイ

`wrangler.jsonc` の `vars.PRESENCE_SOURCE` を取得元に合わせます。対応する設定値を JSON オブジェクトにし、Git 管理対象外の `.env.production.json` に保存します。Presence API 方式でアップロードするキーは `NXAPI_PRESENCE_URL` です。自前方式では上の表の ID とトークンを指定します。[Cloudflare の Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/#upload-secrets-alongside-code)

```powershell
npx wrangler login
npx wrangler deploy --secrets-file .env.production.json
```

デプロイ後、Cron の初回更新を待ち、発行された URL をプロフィール README に画像として貼ります。デザインは `style`、表示言語は `lang=ja`（省略時の既定値）または `lang=en` で選べます。

```md
![Nintendo Switch Activity](https://<worker-domain>/card.svg?style=default&lang=en)
```

最後の正常更新から10分経つと「状態を取得できません」と表示します。GitHub 上の表示は画像キャッシュで遅れる場合があります。
最近プレイしたゲームは、Cron がプレイ中のタイトルを確認した時点から表示できます。指定言語のゲーム名を Nintendo eショップから取得できないときは、取得元が返した名前を使います。

## 最近遊んだゲーム API（オプション）

履歴を使う場合は `npx wrangler d1 create nintendo-recent-games` で D1 を作成し、デプロイに使う `wrangler.jsonc` に次のバインディングを追加します。`database_id` にはコマンドが返した ID を指定します。

```jsonc
"d1_databases": [
  {
    "binding": "RECENT_GAMES_DB",
    "database_name": "nintendo-recent-games",
    "database_id": "<DATABASE_ID>"
  }
]
```

本番は `npx wrangler d1 migrations apply nintendo-recent-games --remote` を実行してから同じ Worker にデプロイします。ローカルで試す場合は `--local` でマイグレーションを適用し、Nintendo の取得元を設定して `npm run dev` で起動します。`/cdn-cgi/local/scheduled` を開くとローカルで Cron を実行できます。 [D1 マイグレーション](https://developers.cloudflare.com/d1/reference/migrations/) · [Cron のローカル検証](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/#testing-scheduled-handlers-in-local-development)

`GET /api/recent-games` は最近観測した順に3タイトルを返します。`GET /api/recent-games?limit=5` のように1〜50件を指定できます。D1 を有効にすると、ゲーム名・累計プレイ時間・観測時刻を公開 API で取得できます。ゲーム画像が未登録の場合や R2 を設定していない場合は `imageUrl` が `null` になります。 [API の設計書](docs/recent-games-api.md)

プレイ時間を取得できないときは、D1 に保存した最後の値を使います。Nintendo 側で公開範囲を変更しても保存済みの時間は公開 API に残ります。公開を止める場合は D1 バインディングを外して再デプロイします。成功した一覧レスポンスは最大60秒キャッシュされます。 [Nintendo のプレイ記録と公開範囲](https://www.nintendo.com/jp/topics/article/d24c7f74-b7bd-11e7-8cda-063b7ac45a6d)

### ゲーム画像を R2 から配信する（オプション）

任天堂の共有ガイドラインは、ゲームからキャプチャーした映像やスクリーンショットを対象としています。公式の文書からは、Presence のカバー画像を R2 に永続保存し、ポートフォリオに再配信する許諾を確認できませんでした。第三者タイトルを含め、画像ごとに権利者の許諾またはその他の適法な根拠を確認できる場合に有効にしてください。 [任天堂の著作物利用ガイドライン](https://www.nintendo.co.jp/networkservice_guideline/ja/index.html) · [任天堂ウェブサイトポリシー](https://www.nintendo.com/jp/about_hp.html)

1. D1 を設定し、`0002_add_recent_game_image_key.sql` までマイグレーションを適用します。
2. `npx wrangler r2 bucket create nintendo-recent-games-images` で非公開バケットを作ります。公開 `r2.dev` URL とカスタムドメインは無効のまま使います。 [Workers から R2 を使う](https://developers.cloudflare.com/r2/api/workers/workers-api-usage/) · [R2 の公開アクセス設定](https://developers.cloudflare.com/r2/buckets/public-buckets/)
3. デプロイに使う `wrangler.jsonc` に次のバインディングを追加します。

```jsonc
"r2_buckets": [
  {
    "binding": "RECENT_GAMES_IMAGES",
    "bucket_name": "nintendo-recent-games-images"
  }
]
```

次回以降の Cron がプレイ中に取得できた画像を `games/{titleId}` に保存し、Worker の `GET /api/games/:titleId/image` から配信します。一覧の `imageUrl` は Worker を基準にしたパスです。画像 API の成功レスポンスは最大1日キャッシュされます。画像公開を止める場合は R2 バインディングを外して再デプロイし、保存済み画像の削除と利用先でのキャッシュ失効を扱います。
