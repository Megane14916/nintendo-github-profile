# 最近遊んだゲーム API の設計

## Worker と有効化

同じ `nintendo-github-presence` Worker がカード、ゲーム一覧、画像配信を提供する。配布する Wrangler 設定はカード用の KV 構成とする。

| 構成 | ストレージの用途 |
| --- | --- |
| KV | `PRESENCE_KV` に SVG カード用のスナップショットを保存する |
| KV＋D1 | `RECENT_GAMES_DB` にゲーム履歴、累計プレイ時間、画像キーを保存する |
| KV＋D1＋R2 | `RECENT_GAMES_IMAGES` にゲーム画像のバイナリを保存する |

履歴を使うデプロイでは、既存の Worker 名と KV バインディングを引き継ぎ、専用 D1 データベースをバインドして `migrations/` の SQL を適用する。画像も使う場合は、非公開 R2 バケットを追加でバインドする。Nintendo の認証情報はいずれの構成でも共用する。 [有効化の手順](../README.md#最近遊んだゲーム-apiオプション)

## 収集と保存

2分ごとの既存 Cron から、カード更新と履歴更新をそれぞれ起動する。両方が必要とする Nintendo の取得結果は、Cron の実行ごとに一度だけ取得して共有する。同じ isolate で実行中の Cron がある場合や、すでに処理を始めた予定時刻以前のイベントは、Cron 全体をスキップする。カードの KV 読み取りと KV メタデータによる重複判定はカード更新内で行う。片方の更新に失敗してももう片方の完了を待ち、失敗した処理は個別に記録する。`npm run refresh` はローカルのカード更新に使う。

`recent_games` テーブルに1タイトルにつき1行を保存する。プレイ中で、正規化済みの Nintendo タイトル ID を取得できた場合に記録する。

| 列 | 内容 |
| --- | --- |
| `title_id` | Nintendo タイトル ID。主キー |
| `title` | 取得元のゲーム名 |
| `total_play_time_minutes` | 最後に取得できた累計プレイ時間（分）。未取得なら `NULL` |
| `last_observed_at_ms` | Presence を実際に取得した時刻 `fetchedAt`（Unix 時刻のミリ秒） |
| `image_key` | R2 の `games/{titleId}`。未登録なら `NULL` |

同じタイトルの再プレイは `UPSERT` で更新する。既存行より新しい `fetchedAt` の場合にだけ上書きし、遅れて保存された古い観測で順序が変わるのを防ぐ。新しい観測の累計プレイ時間が `NULL` の場合は `COALESCE` で以前の値を保持する。Nintendo の公開設定を変更すると以後の取得に影響する場合があるが、保存済みの履歴や時間は引き続き公開 API で返る。公開を取りやめる場合は履歴のバインディングを外すか、対象データの収集を停止した上で保存済みの値を削除する。 [Nintendo のプレイ記録と公開範囲](https://www.nintendo.com/jp/topics/article/d24c7f74-b7bd-11e7-8cda-063b7ac45a6d)

オフラインの観測や取得失敗後も履歴を保持する。旧バージョンで記録した予定時刻は、そのタイトルの次の新しい観測で `fetchedAt` に更新する。有効化後の観測が対象で、2回の観測の間に完結したプレイは記録されない。

### 画像の保存と失敗時の復旧

SVG カードと履歴機能は、同じ Cron 内でゲーム画像のダウンロード結果を共有する。取得処理は既存と同じ HTTPS と許可 URL の検証、JPEG・PNG・WebP の MIME 検証、2 MiB の上限、2.5秒のタイムアウトを適用する。SVG のアバター画像は従来どおり最大512 KiBとし、R2 にはゲーム画像だけを保存する。

D1 への履歴の `UPSERT` と R2 の画像保存は並行に実行する。R2 に `games/{titleId}` があれば既存の画像を使い、なければ `If-None-Match: *` を付けて保存する。D1 の `image_key` は R2 に画像があり、履歴行の保存が完了した後に設定する。画像取得や R2 保存、画像キーの記録だけが失敗した場合も、カードとゲーム履歴は更新される。

失敗後に同じタイトルを再び観測した Cron が処理を再試行する。R2 への保存が済んでいれば、その画像を再保存せずに D1 の `image_key` を記録する。R2 の元画像が取得できなかった場合は、後の観測で取得できたときに保存する。

## API 契約

`GET /api/recent-games?limit=5` の `limit` は省略可能で、既定値は **3**。指定できるのは先頭ゼロのない10進整数 **1〜50** の1値。範囲外、空値、重複指定や小数などは `400` を返す。SQL では `LIMIT` に値をバインドし、`last_observed_at_ms DESC, title_id ASC` のインデックスを使う。

成功時は `200` と `items` の配列を返す。履歴が指定件数より少なければ、取得できた件数だけを返す。

```json
{
  "items": [
    {
      "titleId": "0100000000000000",
      "title": "Starlight Trails",
      "totalPlayTimeMinutes": 125,
      "lastObservedAt": "2026-12-02T03:00:00.000Z",
      "imageUrl": "/api/games/0100000000000000/image"
    }
  ]
}
```

| 状態 | レスポンス |
| --- | --- |
| 履歴が空 | `200` `{"items":[]}` |
| D1 バインディングが未設定 | `404` `{"error":"recent_games_disabled"}` |
| `limit` が無効 | `400` `{"error":"invalid_limit"}` |
| D1 の読み取りに失敗 | `503` `{"error":"recent_games_unavailable"}` |

一覧 API は D1 の履歴を読み出す公開エンドポイント。R2 が未設定、または D1 に画像キーがない場合、`imageUrl` は `null`。成功時は `Cache-Control: public, max-age=60`、エラー時は `Cache-Control: no-store` を返す。

`GET /api/games/:titleId/image` は D1 と R2 の両方が設定されたときに有効になる。16桁の小文字16進数のタイトル ID を受け取り、非公開 R2 バケットから画像をストリーミングする。`Content-Type`、`ETag`、`X-Content-Type-Options: nosniff` と `Cache-Control: public, max-age=86400` を返す。`If-None-Match` が一致した場合は `304`。未設定、無効な ID、画像がない場合は `404`、R2 からの取得失敗は `503` とし、エラーは `no-store` とする。 [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)

### 画像の利用条件

任天堂の公開ガイドラインは、ゲームをキャプチャーした映像やスクリーンショットを対象とする。Presence のカバー画像を永続保存して配信する許諾は公開文書から確認できていない。R2 を有効にする運用者は、ゲームごとの権利者の許諾または適用法令で認められる範囲を確認する。 [任天堂の著作物利用ガイドライン](https://www.nintendo.co.jp/networkservice_guideline/ja/index.html) · [任天堂ウェブサイトポリシー](https://www.nintendo.com/jp/about_hp.html)

## ポートフォリオからの利用

`my-portfolio-v2` では既存の `/api/dashboard` からこの API を呼び、`RecentGamesCard` に渡す想定。同じ Cloudflare アカウントの Worker 間は Service Binding で接続できる。`imageUrl` は Nintendo 側の Worker のルートからの相対パスなので、表示側はその Worker の公開オリジンを基準に解決する。履歴が空の場合と取得エラーの場合は Nintendo Switch タイルで個別に扱う。

## 検証

- KV、KV＋D1、KV＋D1＋R2 の3構成でカードと API の動作を確認する。
- 取得件数、取得時刻での並び順、古い観測の拒否、累計プレイ時間の保持、Cron 全体の重複防止を確認する。
- KV・D1・R2 の失敗を個別に起こし、他の保存処理と次回の画像保存・画像キー登録に与える影響を確認する。
- 同じ画像を1回だけダウンロードすること、R2 に再保存しないこと、画像のバイナリ、レスポンスヘッダーを確認する。
