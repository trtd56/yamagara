//! API キーをキーチェーンに出し入れする小さな口。
//! サーバー（Node）がこのアプリの実行ファイルを `yamagara keychain <get|set|delete> <account>` で呼ぶ。
//! キーは標準入力・標準出力だけで受け渡し、引数・ログには出さない（ps で見えないように）。
use std::io::{Read, Write};

pub const SERVICE: &str = "yamagara-llm";

/// アカウント名（プロバイダ）は決まった名前だけ受ける
fn valid_account(a: &str) -> bool {
    matches!(a, "openai" | "anthropic" | "compatible")
}

/// `keychain` の呼び出しなら処理して終了コードを返す。そうでなければ None
pub fn run_cli(args: &[String]) -> Option<i32> {
    if args.get(1).map(String::as_str) != Some("keychain") {
        return None;
    }
    let (Some(op), Some(account)) = (args.get(2), args.get(3)) else { return Some(2) };
    if !valid_account(account) {
        return Some(2);
    }
    Some(match op.as_str() {
        "get" => match imp::get(account) {
            Some(k) => {
                let _ = std::io::stdout().write_all(k.as_bytes());
                0
            }
            None => 1,
        },
        "set" => {
            let mut key = String::new();
            if std::io::stdin().take(16 * 1024).read_to_string(&mut key).is_err() {
                return Some(2);
            }
            let key = key.trim();
            if key.is_empty() {
                return Some(2);
            }
            if imp::set(account, key) { 0 } else { 1 }
        }
        "delete" => {
            imp::delete(account);
            0
        }
        _ => 2,
    })
}

#[cfg(target_os = "macos")]
mod imp {
    use super::SERVICE;
    use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};
    pub fn get(account: &str) -> Option<String> {
        get_generic_password(SERVICE, account).ok().and_then(|b| String::from_utf8(b).ok())
    }
    pub fn set(account: &str, key: &str) -> bool {
        set_generic_password(SERVICE, account, key.as_bytes()).is_ok()
    }
    pub fn delete(account: &str) {
        let _ = delete_generic_password(SERVICE, account);
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn get(_: &str) -> Option<String> { None }
    pub fn set(_: &str, _: &str) -> bool { false }
    pub fn delete(_: &str) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ignores_other_args_and_rejects_unknown_accounts() {
        assert_eq!(run_cli(&["yamagara".into()]), None);
        assert_eq!(run_cli(&["h".into(), "keychain".into(), "get".into(), "evil".into()]), Some(2));
        assert_eq!(run_cli(&["h".into(), "keychain".into(), "nope".into(), "openai".into()]), Some(2));
    }
}
