//! 回归：流式媒体（直链 / HLS 分片）在上游响应中途断流时，
//! 代理应当按 Range 从已发出的字节处续传，把完整内容交给播放器，而不是让整段失败重下。
use futures_util::StreamExt;
use axum::{
    body::{Body, Bytes},
    http::{HeaderMap, Method, Response, StatusCode, Uri},
    routing::any,
    Router,
};
use hghub_hpp::PluginManager;
use serde_json::json;
use std::{sync::Arc, time::Duration};

const SIZE: usize = 512 * 1024;
const PARTIAL: usize = 96 * 1024;

fn payload(start: usize, end: usize) -> Vec<u8> {
    (start..end).map(|i| (i % 251) as u8).collect()
}

type Seen = Arc<std::sync::Mutex<Vec<(Option<String>, Option<String>)>>>;

async fn fixture(state: axum::extract::State<Seen>, _method: Method, headers: HeaderMap, uri: Uri) -> Response<Body> {
    let state = state.0;
    let range = headers.get("range").and_then(|v| v.to_str().ok()).map(str::to_string);
    let if_range = headers.get("if-range").and_then(|v| v.to_str().ok()).map(str::to_string);
    state.lock().unwrap().push((range.clone(), if_range));
    if uri.path() != "/video.mp4" {
        return Response::builder().status(StatusCode::NOT_FOUND).body(Body::empty()).unwrap();
    }
    match range.as_deref().and_then(|r| r.strip_prefix("bytes=")).and_then(|r| r.split_once('-')) {
        Some((start, _)) => {
            let start: usize = start.parse().unwrap();
            let rest = payload(start, SIZE);
            Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header("content-type", "video/mp4")
                .header("accept-ranges", "bytes")
                .header("etag", "\"resume-v1\"")
                .header("content-range", format!("bytes {start}-{}/{SIZE}", SIZE - 1))
                .header("content-length", rest.len())
                .body(Body::from(rest))
                .unwrap()
        }
        None => {
            // 先正常发 PARTIAL 字节，再让连接中途断掉（模拟 CDN/Wi-Fi 断流）。
            let head = Bytes::from(payload(0, PARTIAL));
            let broken = futures_util::stream::once(async move { Ok::<_, std::io::Error>(head) })
                .chain(futures_util::stream::once(async {
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    Err::<Bytes, std::io::Error>(std::io::Error::new(std::io::ErrorKind::ConnectionReset, "upstream cut"))
                }));
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "video/mp4")
                .header("accept-ranges", "bytes")
                .header("etag", "\"resume-v1\"")
                .header("content-length", SIZE)
                .body(Body::from_stream(broken))
                .unwrap()
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupted_stream_resumes_from_received_offset() {
    let seen: Seen = Arc::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server_state = seen.clone();
    let server = tokio::spawn(async move {
        axum::serve(listener, Router::new().route("/*path", any(fixture)).with_state(server_state)).await.unwrap()
    });

    let dir = tempfile::tempdir().unwrap();
    let manager = Arc::new(PluginManager::with_mode(dir.path().into(), Some(false)).unwrap());
    hghub_hpp::proxy::bind(dir.path());
    hghub_hpp::proxy::set("off", "").unwrap();

    let source = format!(r#"
export const meta={{id:'fixture.resume',name:'Resume',version:'1.0.0',protocol:1,allowInsecureHttp:true}};
export default hg=>({{
  media:{{getDetail({{id}}){{return {{id,title:'Fixture',playlists:[{{id:'main',episodes:[{{id:'one',index:1,label:'1'}}]}}]}};}},
  resolvePlayback({{mediaId}}){{return {{streams:[{{url:'{base}/'+(mediaId==='ok'?'video.mp4':'missing.mp4'),format:'progressive'}}]}};}}}}
}});
"#);
    manager.import_code(source, None, false).await.unwrap();
    let prepared = manager
        .prepare_media("fixture.resume", json!({"mediaId":"ok","episodeId":"one","reason":"play","codecs":["h264"]}), 0, None, uuid::Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert_eq!(prepared.format, "progressive");

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let bytes = tokio::time::timeout(Duration::from_secs(20), async {
        let response = client.get(&prepared.url).send().await.unwrap();
        if response.status() != 200 {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            panic!("unexpected status {status}: {text}");
        }
        assert_eq!(response.headers().get("content-length").and_then(|v| v.to_str().ok()), Some(SIZE.to_string().as_str()));
        response.bytes().await.unwrap()
    })
    .await
    .expect("resumed stream must finish in time");
    assert_eq!(bytes.len(), SIZE);
    assert_eq!(&bytes[..], payload(0, SIZE).as_slice());
    let log = seen.lock().unwrap().clone();
    assert!(log.len() >= 2, "expected an upstream retry, saw {log:?}");
    assert!(log[0].0.is_none(), "first request should be a plain GET");
    let resume_range = log[1].0.clone().expect("second request must carry Range");
    assert_eq!(resume_range, format!("bytes={PARTIAL}-"));
    assert_eq!(log[1].1.as_deref(), Some("\"resume-v1\""));
    server.abort();
}
