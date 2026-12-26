//! Pipe fixture for the installed Hub. No network, authentication or tools.
use std::{
    env, fs,
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

// Both archive suites use this synthetic one-pixel PNG.
const TEST_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==";

// Crash tests opt in with an empty turns file. Count actual turn/start calls
// across processes using only synthetic labels, never prompts or media.
fn wait_for_disconnect(root: &Path, verb: &str, line: &str) -> bool {
    let turns = root.join("turns");
    if !turns.is_file() {
        return false;
    }
    let pause = root.join("pause");
    let phase = fs::read_to_string(&pause).unwrap_or_default();
    let stop = match verb {
        "thread/start" => phase == "before",
        "turn/start" => {
            let item = ["a", "b", "c"]
                .into_iter()
                .find(|id| line.contains(&format!("fixture-{id}.")))
                .unwrap_or("?");
            fs::OpenOptions::new()
                .append(true)
                .open(turns)
                .unwrap()
                .write_all(item.as_bytes())
                .unwrap();
            item == "b" && matches!(phase.as_str(), "submitted" | "published")
        }
        _ => false,
    };
    if !stop {
        return false;
    }
    // Consume the pause once. Subsequent runs keep tracing without blocking.
    fs::rename(pause, root.join("ready")).unwrap();
    if phase != "published" {
        return true;
    }
    // Release the normal reply only after the receipt transaction is blocked.
    let start = Instant::now();
    while !root.join("locked").exists() {
        assert!(start.elapsed() < Duration::from_secs(20));
        thread::sleep(Duration::from_millis(10));
    }
    false
}

fn main() {
    let root = PathBuf::from(env::var_os("CODEX_HOME").unwrap());
    let command = env::args().nth(1).unwrap();
    if command == "hold-lock" {
        // A separate process must outlive the app-server while Hub publishes the GIF.
        let lock = fs::File::options()
            .read(true)
            .write(true)
            .open(env::args_os().nth(2).unwrap())
            .unwrap();
        lock.try_lock().unwrap();
        fs::write(root.join("locked"), []).unwrap();
        assert_eq!(io::stdin().read_line(&mut String::new()).unwrap(), 0);
        return;
    }
    assert_eq!(command, "app-server");
    for name in ["GPT_IMAGE_HUB_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"] {
        assert!(env::var_os(name).is_none());
    }
    let mut lines = io::stdin().lock().lines();
    for verb in [
        "initialize",
        "initialized",
        "account/read",
        "thread/start",
        "turn/start",
    ] {
        let line = lines.next().unwrap().unwrap();
        if verb == "thread/start" && line.contains(r#""method":"account/rateLimits/read""#) {
            println!(r#"{{"id":3,"result":{{}}}}"#);
            return;
        }
        assert!(line.contains(&format!(r#""method":"{verb}""#)));
        if verb == "turn/start" {
            // Check the full reference even when the fixture will block before replying.
            assert!(!line.contains("reference-path.png") && !line.contains("sample.png"));
            assert_eq!(line.matches("data:image/").count(), 1);
            assert!(line.contains(&format!(r#""url":"data:image/png;base64,{TEST_PNG}""#)));
            assert!(line.contains("纸灯笼"));
        }
        if wait_for_disconnect(&root, verb, &line) {
            assert!(lines.next().is_none());
            fs::write(root.join("eof"), []).unwrap();
            return;
        }
        match verb {
            "initialize" => println!(r#"{{"id":1,"result":{{}}}}"#),
            "account/read" => println!(r#"{{"id":2,"result":{{"account":{{"type":"chatgpt"}}}}}}"#),
            "thread/start" => {
                assert!(line.contains(r#""ephemeral":true"#));
                assert!(line.contains(r#""sandbox":"read-only""#));
                println!(
                    r#"{{"id":3,"result":{{"thread":{{"id":"t"}},"modelProvider":"openai","approvalPolicy":"never","sandbox":{{"type":"readOnly","networkAccess":false}}}}}}"#
                );
            }
            "turn/start" => {
                println!(r#"{{"id":4,"result":{{"turn":{{"id":"n"}}}}}}"#);
                println!("{}", fs::read_to_string(root.join("events.jsonl")).unwrap());
            }
            _ => {}
        }
    }
}
