//! Pipe fixture for the installed Hub. No network, authentication or tools.
use std::{
    env, fs,
    io::{self, BufRead},
    path::PathBuf,
};

fn main() {
    assert_eq!(env::args().nth(1).unwrap(), "app-server");
    for name in ["GPT_IMAGE_HUB_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"] {
        assert!(env::var_os(name).is_none());
    }
    let root = PathBuf::from(env::var_os("CODEX_HOME").unwrap());
    let mut lines = io::stdin().lock().lines();
    for verb in [
        "initialize",
        "initialized",
        "account/read",
        "thread/start",
        "turn/start",
    ] {
        let line = lines.next().unwrap().unwrap();
        assert!(line.contains(&format!(r#""method":"{verb}""#)));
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
                assert!(!line.contains("reference-path.png"));
                assert!(line.contains("data:image/png;base64,"));
                assert!(line.contains("纸灯笼"));
                println!(r#"{{"id":4,"result":{{"turn":{{"id":"n"}}}}}}"#);
                println!("{}", fs::read_to_string(root.join("events.jsonl")).unwrap());
            }
            _ => {}
        }
    }
}
